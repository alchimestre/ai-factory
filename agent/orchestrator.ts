import { readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { defineExtension, defineTool, hook, ToolTask, type HookApi, type ToolExecutionResult } from '@earendil-works/pi-durable';
import { arr, obj, opt, str } from '@earendil-works/pi-schema';
import { askAgent, FEATURE_PATTERN, INTEGRATION } from './coder.ts';
import { agentOf, DATA_DIR, MAX_BODY_BYTES } from './service.ts';
import { type Evidence, fitEvidence } from './evidence.ts';
import { tracked } from './telemetry.ts';
import { branchTip } from './branch-tip.ts';
import { type Review, type ReviewMerge } from './reviewer.ts';
import { parsePlan, planDesign, planSkeleton } from './plan.ts';
import { deliverPlan, type FeatureResult } from './deliver-plan.ts';

import { briefFor, parsePages, parseReviews, storePlan } from './brief.ts';
import { requestedDesigns, waitingPlans } from './publish-brief.ts';
import { askPerson, humanTimeoutMs, type About, type PersonAnswer } from './questions.ts';

const MAX_ROUNDS = 3;
const SANDBOX_POLL_MS = 1_000;
const CALL_TIMEOUT_MS = 2_700_000;
const MERGE_ATTEMPTS = 3;
const PENDING_STATUSES = new Set(['fetching', 'building', 'starting']);
const EXPIRY_DELETE_MS = 10_000;
const ROOT_PROBE_MS = 5_000;

export type Peers = {
  coders: CoderPool;
  plannerUrl: string;
  reviewerUrl: string;
  integratorUrl: string;
  judgeUrl: string;
  launcherUrl: string;
  // The code repository the coders push to; the delivered commit is read from it.
  codeRepo: string;
  observer: string;
  // How reviews affect delivery; absent means advisory.
  reviewMerge?: ReviewMerge;
};
export type Delivered = { feature: string; branch: string; sha: string };
type Merge = { status: 'merged'; candidate: string; sameTree: boolean } | { status: 'conflict'; files: string[] } | { status: 'already integrated'; integration: string } | { status: undefined; error: string };
type Sandbox = { id: string; status: string; phases: Record<string, string>; failureLog?: string; address: string; error?: string; expiresAt: number };
type Verdict = { verdict: 'pass' | 'fail' | 'unsure'; passed: number; failed: string[]; unsure: string[]; answered?: number; error?: string; kind?: string };
type Report = (event: string, fields: object) => void;
type Checked = { passed: string; evidence?: object } | { outcome: string } | { feedback: string } | { undecided: string[]; passedCount: number };
// What the person is asked when the judge is unsure.
export type PendingQuestion = About;
function stopText(question: PendingQuestion): string {
  if ('findings' in question) return `Stopped at ${question.commit} for a person: the reviews dispute: ${question.findings.join('; ')}.`;
  return `Stopped at ${question.commit} for a person: the judge could not decide on: ${question.scenarios.join('; ')}.`;
}
type Work = { feature: string; brief: string; scenarioSet: string; startFrom?: string };
type Rework = { feedback: string; startFrom: string; round?: number };
type Merged = { lines: string[]; rework: Record<string, string>; integrated: string[]; head?: string };
type Integration = { text: string; rework: Record<string, string>; integrated?: boolean };
export type Finding = Record<string, unknown> & { blocking: boolean };
// Set on every delivered outcome; only in judge mode did it decide delivery.
export type ReviewOutcome = { ran: true; approved: boolean; findings: Finding[] } | { ran: false; error: string };
// `review` is the review of the delivered commit; it always resolves, and only in judge mode was it waited on.
type Delivery = { delivered: boolean; rounds: number; text: string; branch?: string; sha?: string; review?: Promise<ReviewOutcome> };
const MAX_REVIEW_ERROR_CHARS = 500;
const MAX_SETTLED_TEXT_CHARS = 2000;
export const REVIEW_WAIT_MS = 600_000;

function failedReview(error: unknown): ReviewOutcome {
  return { ran: false, error: (error instanceof Error ? error.message : String(error)).slice(0, MAX_REVIEW_ERROR_CHARS) };
}

// Waits, within one bound, for every pending review. One still unsettled at the bound did not run.
export async function collectReviews(pending: Map<string, Promise<ReviewOutcome>>, timeoutMs = REVIEW_WAIT_MS): Promise<Map<string, ReviewOutcome>> {
  const settled = new Map<string, ReviewOutcome>();
  const all = Promise.all([...pending].map(([feature, review]) => review.then((outcome) => void settled.set(feature, outcome), (error) => void settled.set(feature, failedReview(error)))));
  const stop = new AbortController();
  await Promise.race([all, sleep(timeoutMs, undefined, { signal: stop.signal }).catch(() => undefined)]);
  stop.abort();
  const outcomes = new Map<string, ReviewOutcome>();
  for (const feature of pending.keys()) {
    outcomes.set(feature, settled.get(feature) ?? { ran: false, error: `the review timed out: it had not finished after ${timeoutMs} ms` });
  }
  return outcomes;
}

export function reviewLines(outcomes: Map<string, ReviewOutcome>): string[] {
  return [...outcomes].map(([feature, review]) => {
    if (!review.ran) return `- ${feature}: the review did not run: ${review.error}`;
    const found = review.findings.map((finding) => String(finding.text ?? JSON.stringify(finding))).join('; ') || 'none';
    return `- ${feature}: ${review.approved ? 'approved' : 'did not approve'}; findings: ${found}`;
  });
}

export type FinalDeps = { factory: Pick<Factory, 'integrate'>; reviews: Map<string, Promise<ReviewOutcome>>; reviewWaitMs?: number };

// Merges what is left, has the judge check every feature on the final build, and collects the reviewers' findings. Throws on a factory failure.
export async function runFinalIntegration(features: Delivered[], deps: FinalDeps): Promise<string> {
  const integration = await deps.factory.integrate(features);
  const outcomes = await collectReviews(deps.reviews, deps.reviewWaitMs ?? REVIEW_WAIT_MS);
  deps.reviews.clear();
  const lines = reviewLines(outcomes);
  return lines.length ? `${integration.text}\n\nReviews (advisory):\n${lines.join('\n')}` : integration.text;
}

// `ask` is the call to the planner and the coders; a parameter so tests can replace it.
export function orchestratorExtension(peers: Peers, report: Report, reviewWaitMs = REVIEW_WAIT_MS, ask: typeof askAgent = askAgent, dataDir: string = DATA_DIR) {
  // The planner's reply of each run, kept so a restarted process can still deliver the plan's briefs.
  const planFile = (run: string) => join(dataDir, 'plans', `${encodeURIComponent(run)}.md`);
  // All state is per run, keyed by the run's conversation id.
  // Reviews run alongside integration; the run report waits for them.
  const reviews = new Map<string, Map<string, Promise<ReviewOutcome>>>();
  // The briefs and skeleton of each run's latest plan.
  const briefs = new Map<string, Map<string, string>>();
  const skeletons = new Map<string, string>();
  const designs = new Map<string, string>();
  const reviewsOf = (run: string) => {
    let mine = reviews.get(run);
    if (!mine) reviews.set(run, (mine = new Map()));
    return mine;
  };
  const plans = { briefs, skeletons, designs, file: planFile };
  const reportSettled = (run: string, feature: string, result: FeatureResult) => {
    const passed = result.delivered && result.integrated;
    report('feature settled', { run, feature, passed, branch: result.branch, sha: result.sha, text: result.text.slice(0, MAX_SETTLED_TEXT_CHARS) });
  };
  const deliver = defineTool({
    name: 'deliver_feature',
    description: `Deliver one feature: the coder implements the brief, the sandbox builds and tests it, the judge checks it, `
      + `and failures go back to the coder, up to ${MAX_ROUNDS} rounds. A reviewer reads the diff of the delivered commit. By default its findings are advisory: the outcome does not wait for them and they `
      + 'never send work back. With review.merge judge the outcome waits, and a review that does not approve sends the work back to the coder. Findings come with the result of integrate_features. A delivered feature is merged onto integration. Deliveries run in parallel on separate coders, which can ask '
      + 'each other and merge each other\'s branches. Returns the outcome. Takes minutes.',
    parameters: obj({
      feature: str({ description: 'Feature name from the plan: lowercase letters, digits and dashes' }),
    }),
    replay: 'safe',
    execute: async ({ feature }, api) => {
      if (!FEATURE_PATTERN.test(feature)) return outcome(`feature must match ${FEATURE_PATTERN.source}`, true);
      const run = String(api.conversationId);
      if (!briefs.has(run)) {
        const text = await readFile(planFile(run), 'utf8').catch(() => undefined);
        const reloaded = text === undefined ? undefined : parsePlan(text);
        if (text !== undefined && reloaded?.size) {
          briefs.set(run, reloaded);
          const skeleton = planSkeleton(text);
          if (skeleton !== undefined) skeletons.set(run, skeleton);
          const design = planDesign(text);
          if (design !== undefined) designs.set(run, design);
        }
      }
      const stored = briefFor(briefs.get(run), feature, skeletons.get(run), designs.get(run));
      if ('error' in stored) return outcome(stored.error, true);
      const result = await deliverOne(run, String(api.taskId), feature, stored.brief);
      reportSettled(run, feature, result);
      return outcome(result.text, result.isError);
    },
  });
  const deliverAll = defineTool({
    name: 'deliver_plan',
    description: 'Send the specification to the planner and deliver every feature of its plan: each feature starts once its brief is '
      + 'complete and its dependencies are delivered and integrated, and independent features run in parallel. Returns one outcome per feature, '
      + 'the branch and commit of each delivered feature, the features blocked by a dependency, then the planner\'s assumptions and too-large features. Takes minutes.',
    parameters: obj({
      // Optional: validation runs before beforeTool, which fills it; a required field would reject the model's empty call.
      specification: opt(str({ description: 'Filled in by the system from the first user message; leave it out.' })),
    }),
    replay: 'safe',
    execute: async ({ specification }, api) => {
      if (!specification) return outcome('No specification found: the conversation has no user message to read it from.', true);
      const run = String(api.conversationId);
      const taskId = String(api.taskId);
      briefs.delete(run);
      skeletons.delete(run);
      designs.delete(run);
      await rm(planFile(run), { force: true });
      try {
        const request = `${specification}\n\nPlan id: ${run}`;
        const text = await deliverPlan({
          chunks: (async function* () {
            yield await ask(peers.plannerUrl, `${taskId}-plan`, request, 'plan');
          })(),
          subscribe: (accept) => {
            waitingPlans.set(run, accept);
            return () => void (waitingPlans.get(run) === accept && waitingPlans.delete(run));
          },
          designRequested: () => requestedDesigns.has(run),
          brief: (feature, outline, attempt) => ask(peers.plannerUrl, `${taskId}-brief-${feature}${attempt ? `-retry${attempt}` : ''}`, `${specification}\n\nOutline:\n${outline}\n\nFeature: ${feature}`, 'brief'),
          deliver: (feature, brief) => deliverOne(run, taskId, feature, brief),
          store: (plan, ended) => storePlan(plans, run, plan, ended),
          integrate: (features) => runFinalIntegration(features, { factory: new Factory(peers, `${taskId}-integration`, report), reviews: reviewsOf(run), reviewWaitMs }),
          settled: (feature, result) => reportSettled(run, feature, result),
        });
        return outcome(text);
      } catch (error) {
        report('planning failed', { error: String(error) });
        return outcome(`The planner failed: ${error}`, true);
      } finally {
        requestedDesigns.delete(run);
      }
    },
  });
  const integrate = defineTool({
    name: 'integrate_features',
    description: 'Merge delivered features into the integration branch one at a time, in the order given. A merge that '
      + 'changes the delivered code is built and tested before integration moves; a feature that conflicts or breaks the '
      + 'build is reported and left out. Then the judge checks every integrated feature, each on a fresh build. Takes minutes.',
    parameters: obj({
      features: arr(obj({
        feature: str({ description: 'Feature name' }),
        branch: str({ description: 'Branch from the delivery outcome, agents/<pod>/<feature>' }),
        sha: str({ description: 'Full 40-character SHA from the delivery outcome' }),
      })),
    }),
    replay: 'safe',
    execute: async ({ features }, api) => {
      const factory = new Factory(peers, `${api.taskId}-integration`, report);
      try {
        return outcome(await runFinalIntegration(features, { factory, reviews: reviewsOf(String(api.conversationId)), reviewWaitMs }));
      } catch (error) {
        report('integration failed', { error: String(error) });
        return outcome(`The factory failed, not the code: ${error}`, true);
      }
    },
  });
  return defineExtension({ name: 'orchestrator', tools: [deliverAll, deliver, integrate], hooks: [hook(ToolTask, { beforeTool: fillSpecification })] });

  // Delivers one brief and merges it onto integration, reworking a conflict once; never throws.
  async function deliverOne(run: string, taskId: string, feature: string, brief: string): Promise<FeatureResult> {
    const askAPerson = (question: PendingQuestion) => askPerson(question, humanTimeoutMs());
    const factory = new Factory(peers, `${taskId}-${feature}`, report, ask, askAPerson);
    try {
      const delivery = await factory.deliver(feature, brief);
      if (delivery.review) reviewsOf(run).set(feature, delivery.review);
      report('delivered', { feature, delivered: delivery.delivered, rounds: delivery.rounds });
      const integration = await integrateDelivery(factory, feature, delivery);
      const rework = integration?.rework[feature];
      if (!rework || !delivery.branch) {
        const text = integration ? `${delivery.text}\n\nIntegration:\n${integration.text}` : delivery.text;
        return { text, isError: false, delivered: delivery.delivered, integrated: integration?.integrated ?? false, branch: delivery.branch, sha: delivery.sha };
      }
      // Parallel features that edit one file conflict at merge time; the coder reworks it here, without an orchestrator turn.
      report('integration rework', { feature, from: delivery.branch });
      const reworker = new Factory(peers, `${taskId}-${feature}-rework`, report, ask, askAPerson);
      const redelivery = await reworker.deliver(feature, brief, feature, { feedback: rework, startFrom: delivery.branch });
      if (redelivery.review) reviewsOf(run).set(feature, redelivery.review);
      report('delivered', { feature, delivered: redelivery.delivered, rounds: redelivery.rounds, rework: true });
      const reintegration = await integrateDelivery(reworker, feature, redelivery);
      const firstIntegration = `First integration:\n${integration.text}`;
      const text = `${firstIntegration}\n\nReworked: ${redelivery.text}${reintegration ? `\n\nIntegration:\n${reintegration.text}` : ''}`;
      return { text, isError: false, delivered: redelivery.delivered, integrated: reintegration?.integrated ?? false, branch: redelivery.branch, sha: redelivery.sha };
    } catch (error) {
      report('delivery failed', { feature, error: String(error) });
      return { text: `The factory failed, not the code: ${error}`, isError: true, delivered: false, integrated: false };
    }
  }

  // Judging waits for integrate_features: the delivered branch was judged already, and a merge that changes it is rebuilt.
  async function integrateDelivery(factory: Factory, feature: string, delivery: Delivery): Promise<Integration | undefined> {
    if (!delivery.delivered || !delivery.branch || !delivery.sha) return undefined;
    const { lines, rework, integrated } = await factory.merge([{ feature, branch: delivery.branch, sha: delivery.sha }]);
    return { text: lines.join('\n'), rework, integrated: integrated.includes(feature) };
  }
}

// Every side effect is keyed by the run and round, so a replayed delivery resumes instead of duplicating work:
// the coder dedupes on messageId and the launcher keys sandboxes on the SHA.
export class Factory {
  private readonly peers: Peers;
  private readonly runId: string;
  private readonly report: Report;
  // The call to a coder; a field so tests can replace it.
  private ask: typeof askAgent;
  // Without it, an unsure verdict stops the feature; with it, a person is asked and it resolves with the answer, or undefined when none came.
  private readonly askPerson?: (question: PendingQuestion) => Promise<PersonAnswer | undefined>;

  constructor(peers: Peers, runId: string, report: Report, ask: typeof askAgent = askAgent, askPerson?: (question: PendingQuestion) => Promise<PersonAnswer | undefined>) {
    this.ask = ask;
    this.askPerson = askPerson;
    this.peers = peers;
    this.runId = runId;
    this.report = report;
  }

  // `scenarioSet` names the judge's scenario directory; it differs from `feature` only when one set checks several branches.
  // `rework` sends a coder back to an earlier attempt with feedback, such as a conflict with integration.
  async deliver(feature: string, brief: string, scenarioSet = feature, rework?: Rework): Promise<Delivery> {
    const work = { feature, brief, scenarioSet, startFrom: rework?.startFrom };
    return this.peers.coders.use((coder) => this.roundsOn(coder, work, rework?.feedback ?? '', rework?.round ?? 1));
  }

  private async roundsOn(coder: Coder, work: Work, feedback: string, firstRound = 1): Promise<Delivery> {
    const { feature, brief, scenarioSet, startFrom } = work;
    const branch = `agents/${coder.name}/${feature}`;
    // The integration head at handout: a branch still at it, or at the last built tip, holds nothing new.
    let lastDelivered = (await this.tip(INTEGRATION)) ?? (await this.tip('main'));
    for (let round = firstRound; round <= MAX_ROUNDS; round++) {
      const handedOver = round === firstRound && startFrom !== branch ? startFrom : undefined;
      const request = coderRequest(feature, brief, feedback, handedOver);
      const reply = await this.ask(coder.url, `${this.runId}-${round}`, request, feature);
      const sha = await this.tip(branch);
      this.report('coded', { feature, round, sha, coder: coder.name });
      if (!sha || sha === lastDelivered) {
        const text = `Not delivered: in round ${round} the coder pushed no new commit. Its reply:\n${reply}`;
        return { delivered: false, rounds: round, text, branch };
      }
      lastDelivered = sha;
      let checked = await this.check(scenarioSet, `${branch} at ${sha}`, sha, brief);
      if ('feedback' in checked) {
        feedback = checked.feedback;
        continue;
      }
      if ('outcome' in checked) return { delivered: checked.outcome.startsWith('Delivered'), rounds: round, text: checked.outcome, branch, sha };
      if ('undecided' in checked) {
        const commit = `${branch} at ${sha}`;
        const question = { feature, commit, scenarios: checked.undecided };
        const answer = await this.askPerson?.(question);
        if (!answer) return { delivered: false, rounds: round, text: stopText(question), branch, sha };
        this.report('person answered', { feature, round, sha, verdict: answer.verdict });
        if (answer.verdict === 'fail') {
          feedback = answer.note?.trim() || 'The person rejected the commit.';
          continue;
        }
        // A pass delivers the commit as a judge pass would.
        checked = { passed: `Delivered ${commit}: ${checked.passedCount} acceptance scenarios pass.` };
      }
      // Advisory: started, not awaited, so a review that rejects or never settles cannot change the delivery.
      const reviewing = this.review(work, sha, checked.passed, checked.evidence);
      const review = reviewing.then((reviewed) => reviewed.review ?? failedReview('the review returned no outcome'), failedReview);
      if ((this.peers.reviewMerge ?? 'advisory') !== 'advisory') {
        const { rework, disputed } = await reviewing.catch(() => ({ rework: undefined, disputed: undefined }));
        if (disputed) {
          const question = { feature, commit: `${branch} at ${sha}`, findings: disputed };
          const answer = await this.askPerson?.(question);
          if (!answer) return { delivered: false, rounds: round, text: stopText(question), branch, sha };
          this.report('person answered', { feature, round, sha, verdict: answer.verdict, kind: 'review' });
          if (answer.verdict === 'fail') {
            feedback = `${answer.note?.trim() || 'The person rejected the commit.'}\n\nDisputed findings:\n${disputed.map((finding) => `- ${finding}`).join('\n')}`;
            continue;
          }
        } else if (rework !== undefined) {
          this.report('review sent back', { feature, round, sha });
          feedback = rework;
          continue;
        }
      }
      return { delivered: true, rounds: round, text: checked.passed, branch, sha, review };
    }
    return { delivered: false, rounds: MAX_ROUNDS, text: `Not delivered after ${MAX_ROUNDS} rounds, last at ${branch}. Last feedback:\n${feedback}`, branch };
  }

  private tip(branch: string): Promise<string | null> {
    return branchTip(this.peers.codeRepo, branch);
  }

  private async check(feature: string, commit: string, sha: string, brief?: string): Promise<Checked> {
    const sandbox = await this.runSandbox(sha);
    this.report('sandbox', { feature, sha, status: sandbox.status, phases: sandbox.phases });
    try {
      if (sandbox.status === 'failed') return { feedback: buildFeedback(sandbox) };
      if (sandbox.status === 'built') return { passed: `Delivered ${commit}: the build, with the repository's own tests, passes. The app serves nothing, so the judge checked nothing.` };
      if (sandbox.status !== 'ready') throw new Error(`sandbox ${sandbox.id} ended ${sandbox.status}`);
      const verdict = await this.judgeAndRebuild(feature, sha, sandbox.address);
      if ('feedback' in verdict) return verdict;
      if (verdict.error) return { outcome: `Stopped: the judge could not check ${feature}: ${verdict.error}` };
      if (verdict.verdict === 'unsure' && this.askPerson) return { undecided: verdict.unsure, passedCount: verdict.passed };
      if (verdict.verdict === 'pass') {
        const passed = `Delivered ${commit}: ${verdict.passed} acceptance scenarios pass.`;
        const evidence = brief === undefined ? undefined : await this.inspect(feature, sha, sandbox, brief, verdict);
        return evidence ? { passed, evidence } : { passed };
      }
      if (verdict.verdict === 'unsure') return { outcome: `Stopped at ${commit} for a person: the judge could not decide on: ${verdict.unsure.join('; ')}.` };
      return { feedback: `The acceptance check found these behaviours missing or wrong:\n${verdict.failed.map((behaviour) => `- ${behaviour}`).join('\n')}` };
    } finally {
      await this.destroy(sandbox);
    }
  }

  // Screenshots and axe violations of the brief's pages, only for ui or ux reviews; a failure is reported and the review goes on without them.
  // It starts only when the app is serving: the judge's requests were answered, or with no scenarios, GET / answers.
  private async inspect(feature: string, sha: string, sandbox: Sandbox, brief: string, verdict: Verdict): Promise<object | undefined> {
    const types = parseReviews(brief);
    if (!types.includes('ui') && !types.includes('ux')) return undefined;
    if (!(await this.serving(sandbox.address, verdict))) {
      this.report('inspection skipped', { feature, sha, reason: 'the app served no request' });
      return undefined;
    }
    try {
      const body = JSON.stringify({ paths: parsePages(brief) });
      return await this.call<object>(this.peers.launcherUrl, `/sandboxes/${sandbox.id}/inspections`, { method: 'POST', body });
    } catch (error) {
      this.report('inspection failed', { feature, sha, error: String(error).slice(0, MAX_REVIEW_ERROR_CHARS) });
      return undefined;
    }
  }

  private async serving(address: string, verdict: Verdict): Promise<boolean> {
    if (verdict.passed + verdict.failed.length + verdict.unsure.length > 0) return (verdict.answered ?? verdict.passed) > 0;
    return this.rootAnswers(address);
  }

  // Any HTTP status counts; a refused connection or no answer within the time does not.
  private async rootAnswers(address: string): Promise<boolean> {
    try {
      const response = await fetch(`http://${address}/`, { redirect: 'manual', signal: AbortSignal.timeout(ROOT_PROBE_MS) });
      await response.body?.cancel();
      return true;
    } catch {
      return false;
    }
  }

  // A classifier error is judged once more on a rebuild of the same commit; a second one stops as it always did.
  private async judgeAndRebuild(feature: string, sha: string, address: string): Promise<Verdict | { feedback: string }> {
    const first = await this.judgeAttempt(feature, sha, address, false);
    if (!first.failed) return first.verdict as Verdict;
    const rebuilt = await this.runSandbox(sha);
    this.report('sandbox', { feature, sha, status: rebuilt.status, phases: rebuilt.phases, rebuild: true });
    try {
      if (rebuilt.status === 'failed') return { feedback: buildFeedback(rebuilt) };
      if (rebuilt.status !== 'ready') throw new Error(`sandbox ${rebuilt.id} ended ${rebuilt.status}`);
      const second = await this.judgeAttempt(feature, sha, rebuilt.address, true);
      if (second.verdict) return second.verdict;
      throw second.error;
    } finally {
      await this.destroy(rebuilt);
    }
  }

  private async judgeAttempt(feature: string, sha: string, address: string, rebuild: boolean): Promise<{ verdict?: Verdict; error?: unknown; failed: boolean }> {
    try {
      const verdict = await this.askJudge(feature, address);
      this.report('judged', { feature, sha, ...verdict, ...(rebuild ? { rebuild } : {}) });
      return { verdict, failed: verdict.kind === 'classifier' };
    } catch (error) {
      if ((error as { reply?: { kind?: string } }).reply?.kind !== 'classifier') throw error;
      return { error, failed: true };
    }
  }

  // Runs once the build and checks pass. A review that fails to run never blocks; `rework` is set only when judge mode does not approve.
  private async review(work: Work, sha: string, passed: string, evidence?: object): Promise<{ outcome: string; review: ReviewOutcome; rework?: string; disputed?: string[] }> {
    try {
      return await this.askReview(work, sha, passed, evidence);
    } catch (error) {
      const message = (error instanceof Error ? error.message : String(error)).slice(0, MAX_REVIEW_ERROR_CHARS);
      this.report('review failed', { feature: work.feature, sha, error: message });
      return { outcome: `${passed}\nCode review failed, so it gave no findings: ${message}`, review: { ran: false, error: message } };
    }
  }

  private async askReview(work: Work, sha: string, passed: string, evidence?: object): Promise<{ outcome: string; review: ReviewOutcome; rework?: string; disputed?: string[] }> {
    const request = { feature: work.feature, brief: work.brief, sha, types: parseReviews(work.brief) };
    const fitted = evidence && fitEvidence(evidence as Evidence, Buffer.byteLength(JSON.stringify(request)), MAX_BODY_BYTES);
    const body = JSON.stringify({ ...request, ...(fitted && { evidence: fitted }) });
    const review = await this.call<Review>(this.peers.reviewerUrl, '/reviews', { method: 'POST', body });
    const typed = review !== null && typeof review === 'object' && !('error' in review) ? { reviews: Array.isArray(review.reviews) ? review.reviews : [] } : {};
    this.report('reviewed', { feature: work.feature, sha, ...review, ...typed });
    if (review === null || typeof review !== 'object') throw new Error('the reviewer returned no review');
    if ('error' in review) throw new Error(String(review.error));
    if (typeof review.approved !== 'boolean') throw new Error('the reviewer returned a review without a verdict');
    // The reviewer's findings are one text, a line each; a list of findings is kept as it came.
    const raw: unknown = review.findings;
    const items: unknown[] = Array.isArray(raw) ? raw : typeof raw === 'string' ? raw.split('\n').filter((line) => line.trim()).map((text) => ({ text })) : [];
    const mode = this.peers.reviewMerge ?? 'advisory';
    const approved = mode === 'judge' ? review.judged?.approved === true : review.approved;
    let rework: string | undefined;
    const judged = review.judged;
    const disputed = mode === 'judge' && judged?.unsure === true && Array.isArray(judged.disputed) && judged.disputed.length > 0 && judged.disputed.every((line) => typeof line === 'string') ? judged.disputed : undefined;
    if (!approved && mode === 'judge' && !disputed) rework = typeof review.judged?.findings === 'string' && review.judged.findings.trim() ? review.judged.findings : 'The review judge did not approve and gave no findings.';
    const marker = items.some((item) => item !== null && typeof item === 'object' && 'blocking' in item) ? 'advisoryBlocking' : 'blocking';
    const findings = items.map((item) => ({ ...(item !== null && typeof item === 'object' ? item : { text: String(item) }), [marker]: !approved })) as Finding[];
    const shown = typeof raw === 'string' ? raw : JSON.stringify(raw ?? []);
    const verdict = approved ? 'approved' : 'did not approve';
    const perType = (Array.isArray(review.reviews) ? review.reviews : []).map((entry) => {
      const list = Array.isArray(entry.findings) ? entry.findings : [];
      return `${entry.type}: ${entry.approved ? 'APPROVE' : 'REQUEST CHANGES'}\n${list.length ? list.join('\n') : 'no findings'}`;
    });
    const detail = perType.length ? `\nBy type:\n${perType.join('\n')}` : '';
    const outcome = `${passed}\nCode review (${mode}) ${verdict}. Its findings:\n${shown}${detail}`;
    return { outcome, review: { ran: true, approved, findings }, ...(rework !== undefined && { rework }), ...(disputed && { disputed }) };
  }

  async integrate(features: Delivered[]): Promise<Integration> {
    const { lines, rework, integrated, head } = await this.merge(features);
    if (!head) return { text: lines.join('\n'), rework };
    const judged = await this.judgeIntegration(integrated, head);
    return { text: [...lines, ...judged].join('\n'), rework };
  }

  async merge(features: Delivered[]): Promise<Merged> {
    const merged: Merged = { lines: [], rework: {}, integrated: [] };
    for (const delivered of features) {
      const result = await this.integrateOne(delivered);
      merged.lines.push(`${delivered.feature}: ${result.text}`);
      if (result.rework) merged.rework[delivered.feature] = result.rework;
      if (!result.integration) continue;
      merged.integrated.push(delivered.feature);
      merged.head = result.integration;
    }
    return merged;
  }

  // Deliveries integrate in parallel: the integrator refuses a candidate that integration moved past, and it is merged again.
  private async integrateOne(delivered: Delivered): Promise<{ text: string; integration?: string; rework?: string }> {
    let refusal = '';
    for (let attempt = 1; attempt <= MERGE_ATTEMPTS; attempt++) {
      const merge = await this.call<Merge>(this.peers.integratorUrl, '/merges', { method: 'POST', body: JSON.stringify(delivered) });
      this.report('merge', { ...delivered, ...merge });
      if (merge.status === 'already integrated') return { text: 'already on integration.', integration: merge.integration };
      if (merge.status === 'conflict') return conflictRework(merge.files);
      if (merge.status !== 'merged') return { text: `the integrator refused it: ${merge.error}` };
      // A merge that leaves the delivered tree unchanged was already built, tested and judged as the feature branch.
      const broken = merge.sameTree ? undefined : await this.buildFailure(delivered.feature, merge.candidate);
      if (broken) return { text: `merged with integration, it breaks the build:\n${broken}`, rework: `Merged with integration, your branch breaks the build. Call \`git_merge\` with integration and fix it.\n${broken}` };
      const promotion = await this.promote(merge.candidate);
      this.report('promotion', { feature: delivered.feature, candidate: merge.candidate, ...promotion });
      if (promotion.integration) return { text: `integrated at ${promotion.integration}.`, integration: promotion.integration };
      refusal = promotion.error ?? 'no reason given';
    }
    return { text: `integration did not move after ${MERGE_ATTEMPTS} merges: ${refusal}` };
  }

  // A 409 is the integrator refusing a candidate integration moved past: its { error } body is an answer, not a failure.
  private async promote(candidate: string): Promise<{ integration?: string; error?: string }> {
    try {
      return await this.call<{ integration?: string; error?: string }>(this.peers.integratorUrl, '/promotions', { method: 'POST', body: JSON.stringify({ candidate }) });
    } catch (error) {
      const { status, reply } = error as { status?: number; reply?: { error?: unknown } };
      if (status !== 409 || typeof reply?.error !== 'string') throw error;
      return { error: reply.error };
    }
  }

  private async buildFailure(feature: string, candidate: string): Promise<string | undefined> {
    const sandbox = await this.runSandbox(candidate);
    this.report('sandbox', { feature, sha: candidate, status: sandbox.status, phases: sandbox.phases });
    try {
      if (sandbox.status === 'failed') return buildFeedback(sandbox);
      if (sandbox.status !== 'ready' && sandbox.status !== 'built') throw new Error(`sandbox ${sandbox.id} ended ${sandbox.status}`);
      return undefined;
    } finally {
      await this.destroy(sandbox);
    }
  }

  // A judged app keeps the state its scenarios created, so each feature is judged on its own fresh sandbox.
  // Each feature runs concurrently on its own tagged sandbox, so the sandboxes of one commit do not collide.
  private async judgeIntegration(features: string[], head: string): Promise<string[]> {
    const settled = await Promise.allSettled(features.map((feature, index) => this.judgeOne(feature, head, integrationTag(index, feature))));
    const failure = settled.find((result) => result.status === 'rejected');
    if (failure) throw (failure as PromiseRejectedResult).reason;
    const outcomes = settled.map((result) => (result as PromiseFulfilledResult<{ line?: string; stop?: string }>).value);
    const stopped = outcomes.find((outcome) => outcome.stop);
    if (stopped) return [stopped.stop as string];
    return [`Integration at ${head}, judged:`, ...outcomes.map((outcome) => outcome.line as string)];
  }

  private async judgeOne(feature: string, head: string, tag: string): Promise<{ line?: string; stop?: string }> {
    const sandbox = await this.runSandbox(head, tag);
    this.report('sandbox', { feature: INTEGRATION, sha: head, status: sandbox.status, phases: sandbox.phases });
    try {
      if (sandbox.status === 'failed') return { stop: `Integration at ${head} fails its build: ${buildFeedback(sandbox)}` };
      if (sandbox.status === 'built') return { stop: `Integration at ${head} builds and passes its tests; the app serves nothing, so the judge checked nothing.` };
      if (sandbox.status !== 'ready') throw new Error(`sandbox ${sandbox.id} ended ${sandbox.status}`);
      const verdict = await this.askJudge(feature, sandbox.address);
      this.report('judged', { feature, sha: head, ...verdict });
      return { line: `- ${feature}: ${verdict.error ? `judge error: ${verdict.error}` : `${verdict.verdict}, ${verdict.passed} passed${verdict.failed.length ? `; failing: ${verdict.failed.join('; ')}` : ''}`}` };
    } finally {
      await this.destroy(sandbox);
    }
  }

  // One tracked call for the whole wait: the polls beneath it would log a line each second.
  private runSandbox(sha: string, tag?: string): Promise<Sandbox> {
    return tracked(agentOf(this.peers.launcherUrl), 'sandbox', () => this.polledSandbox(sha, tag));
  }

  // A SHA's sandbox may still be shutting down from an earlier check of the same SHA; ask again once it is gone.
  private async polledSandbox(sha: string, tag?: string): Promise<Sandbox> {
    const body = JSON.stringify({ sha, observer: this.peers.observer, ...(tag && { tag }) });
    let sandbox = await this.request<Sandbox>(this.peers.launcherUrl, '/sandboxes', { method: 'POST', body });
    while (sandbox.status === 'destroying' || PENDING_STATUSES.has(sandbox.status)) {
      if (!sandbox.id) throw new Error(`launcher refused the sandbox: ${sandbox.error}`);
      if (Date.now() > sandbox.expiresAt) {
        await this.destroy(sandbox, EXPIRY_DELETE_MS);
        throw new Error(`sandbox ${sandbox.id} still ${sandbox.status} at its expiry`);
      }
      await sleep(SANDBOX_POLL_MS);
      sandbox = sandbox.status === 'destroying'
        ? await this.request<Sandbox>(this.peers.launcherUrl, '/sandboxes', { method: 'POST', body })
        : await this.request<Sandbox>(this.peers.launcherUrl, `/sandboxes/${sandbox.id}`);
    }
    if (!sandbox.id) throw new Error(`launcher refused the sandbox: ${sandbox.error}`);
    return sandbox;
  }

  // A failed teardown must never replace the round's result or error, so nothing escapes, not even from the log call.
  private async destroy(sandbox: Sandbox, timeoutMs = CALL_TIMEOUT_MS): Promise<void> {
    try {
      await this.request(this.peers.launcherUrl, `/sandboxes/${sandbox.id}`, { method: 'DELETE' }, timeoutMs);
    } catch (error) {
      try {
        this.report('sandbox destroy failed', { sandbox: sandbox.id, error: String(error) });
      } catch {
        // Logging is best effort.
      }
    }
  }

  private askJudge(feature: string, address: string): Promise<Verdict> {
    return this.call<Verdict>(this.peers.judgeUrl, '/verdicts', { method: 'POST', body: JSON.stringify({ feature, address }) });
  }

  private call<T = unknown>(base: string, path: string, init: RequestInit = {}): Promise<T> {
    return tracked(agentOf(base), path.slice(1), () => this.request<T>(base, path, init));
  }

  private async request<T = unknown>(base: string, path: string, init: RequestInit = {}, timeoutMs = CALL_TIMEOUT_MS): Promise<T> {
    const response = await fetch(base + path, { ...init, headers: { 'Content-Type': 'application/json' }, signal: AbortSignal.timeout(timeoutMs) });
    if (!response.ok) {
      const text = await response.text().catch(() => undefined);
      const body = text === undefined ? '<unreadable body>' : text.slice(0, 200);
      const failure = new Error(`${base + path} replied ${response.status}: ${body}`);
      throw Object.assign(failure, { reply: parsedReply(text), status: response.status });
    }
    return (await response.json()) as T;
  }
}


type EntriesApi = Pick<HookApi, 'entries'>;
type EntriesContext = Parameters<HookApi['entries']>[3];

const NO_SPECIFICATION = 'No specification found: the conversation has no user message to read it from.';

// beforeTool hook: fills deliver_plan's `specification` from the conversation's first user message; other calls pass untouched.
export async function fillSpecification(call: { name: string }, api: EntriesApi, context: EntriesContext): Promise<{ arguments: { specification: string } } | { block: string } | undefined> {
  if (call.name !== 'deliver_plan') return undefined;
  const specification = await specificationOf(api, context);
  return specification === undefined ? { block: NO_SPECIFICATION } : { arguments: { specification } };
}

const ENTRIES_PAGE = 50;

// The text of the first user message among the run's entries, read through the pi-durable entries API.
async function specificationOf(api: EntriesApi, context: EntriesContext): Promise<string | undefined> {
  let cursor: Parameters<HookApi['entries']>[2];
  do {
    const page = await api.entries({ order: 'ascending' }, ENTRIES_PAGE, cursor, context);
    for (const entry of page.items) {
      const user = entry.model?.find((message) => message.role === 'user');
      if (!user) continue;
      if (typeof user.content === 'string') return user.content;
      return user.content.filter((part) => part.type === 'text').map((part) => part.text).join('');
    }
    cursor = page.next;
  } while (cursor !== undefined);
  return undefined;
}

// The JSON body of an error reply, so a caller reads its fields instead of its text; anything else has none.
function parsedReply(text: string | undefined): object | undefined {
  try {
    const parsed: unknown = JSON.parse(text ?? '');
    return parsed !== null && typeof parsed === 'object' ? parsed : undefined;
  } catch {
    return undefined;
  }
}

const MAX_TAG_LENGTH = 20;

// A sandbox tag unique within one integration: the feature's index, then as much of its name as fits.
export function integrationTag(index: number, feature: string): string {
  const prefix = `f${index}`;
  const slug = feature.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
  const room = MAX_TAG_LENGTH - prefix.length - 1;
  const kept = slug.slice(0, Math.max(room, 0)).replace(/-+$/, '');
  return kept ? `${prefix}-${kept}` : prefix;
}

export type Coder = { name: string; url: string };

// CODER_URLS lists coder-0, coder-1, … in order; a local factory's URLs are all localhost, so names come from the position.
export function codersOf(urls: string[]): Coder[] {
  return urls.map((url, index) => ({ name: `coder-${index}`, url }));
}

// A coder pod has one working copy, so it works on one delivery at a time; parallel deliveries need several pods.
export class CoderPool {
  private readonly idle: Coder[];
  private readonly waiting: ((coder: Coder) => void)[] = [];

  constructor(coders: Coder[]) {
    this.idle = [...coders];
  }

  async use<T>(work: (coder: Coder) => Promise<T>): Promise<T> {
    const coder = this.idle.shift() ?? await new Promise<Coder>((resolve) => this.waiting.push(resolve));
    try {
      return await work(coder);
    } finally {
      const next = this.waiting.shift();
      if (next) next(coder);
      else this.idle.push(coder);
    }
  }
}

// `startFrom` is another coder's branch holding the attempt to rework, when the work changed hands.
export function coderRequest(feature: string, brief: string, feedback: string, startFrom?: string): string {
  const request = `Feature: ${feature}\n\n${brief}`;
  if (!feedback) return request;
  const attempt = startFrom
    ? `Another coder's last attempt is on \`${startFrom}\`: call \`git_checkout\` with \`from: "${startFrom}"\` to continue it.`
    : 'The branch already holds your last attempt.';
  return `${request}\n\n## Rework\n\n${attempt} The factory checked it:\n\n${feedback}`;
}

// A fetch that fails is the factory's fault (token, network), so it is thrown instead of sent to the coder as feedback.
export function buildFeedback(sandbox: Sandbox): string {
  const failedPhase = Object.entries(sandbox.phases).find(([, state]) => state === 'failed')?.[0] ?? 'unknown';
  if (failedPhase === 'fetch') throw new Error(`sandbox ${sandbox.id} could not fetch the commit: ${sandbox.failureLog ?? sandbox.error ?? 'no log'}`);
  const log = sandbox.failureLog ?? '(no log)';
  if (failedPhase === 'run') return `The build and tests passed, but the app exited with an error when started. The end of its output:\n\n${log}`;
  return `The ${failedPhase} phase failed. The end of its log:\n\n${log}`;
}

function conflictRework(conflicted: string[]): { text: string; rework: string } {
  const files = conflicted.join(', ');
  const rework = `Your branch conflicts with integration in ${files}: other features changed them since you started. Call \`git_merge\` with integration, resolve every conflict so both sides keep working, and commit.`;
  return { text: `conflicts with integration in ${files}.`, rework };
}

function outcome(text: string, isError = false): ToolExecutionResult {
  return { output: [{ type: 'text', text }], isError };
}
