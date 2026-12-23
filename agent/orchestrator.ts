import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import type { Models } from '@earendil-works/pi-ai';
import { defineExtension, defineTool, hook, ToolTask, type HookApi, type ToolExecutionResult } from '@earendil-works/pi-durable';
import { obj, opt, str } from '@earendil-works/pi-schema';
import { askAgent, INTEGRATION } from './coder.ts';
import type { ModelSpec } from './model.ts';
import { agentOf, DATA_DIR, MAX_BODY_BYTES, messageOf } from './service.ts';
import { applyLesson, loadSkillSet, renderSkills, type SkillSet } from './skills.ts';
import { blockingViolations, type Evidence, fitEvidence, parseEvidence } from './evidence.ts';
import { tracked } from './telemetry.ts';
import { branchTip, mergeBase } from './branch-tip.ts';
import { type Review, type ReviewMerge } from './reviewer.ts';
import type { SkeletonFile } from './skeleton.ts';
import { deliverPlan, type FeatureResult } from './deliver-plan.ts';

import { briefFor, parsePages, parseReviews, storePlan } from './brief.ts';
import { outlinedPlans, requestedDesigns, waitingPlans, waitingSkeletons } from './publish-brief.ts';
import { askPerson, humanTimeoutMs, type About, type PersonAnswer } from './questions.ts';
import { firstUserText } from './conversation.ts';
import type { Coder, CoderPool } from './coder-pool.ts';
import { collectReviews, failedReview, MAX_REVIEW_ERROR_CHARS, REVIEW_WAIT_MS, reviewLines, type Finding, type ReviewOutcome } from './reviews.ts';

const MAX_ROUNDS = 3;
const SANDBOX_POLL_MS = 1_000;
const CALL_TIMEOUT_MS = 2_700_000;
const MERGE_ATTEMPTS = 3;
const PENDING_STATUSES = new Set(['fetching', 'building', 'starting']);
const EXPIRY_DELETE_MS = 10_000;
const ROOT_PROBE_MS = 5_000;
// The name a skeleton build check reports its sandbox under, where a feature check reports the feature.
const SKELETON_CHECK = 'skeleton';
// The tag of the second sandbox a classifier error asks for: without one the launcher hands back the first, still running.
const REJUDGE_TAG = 'rejudge';
// Its own sandbox id: the failed sandbox of the same commit may still be terminating.
const REBUILD_TAG = 'rebuild';
// Integration judging's tag: untagged, its sandbox would be the merge check's of the same commit, possibly still being destroyed.
const INTEGRATION_TAG = 'final';
// The planner waits on the check in one HTTP request, which its client closes after 300 s without a response.
const SKELETON_CHECK_MS = 240_000;
const MS_PER_SECOND = 1000;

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
  // How reviews affect delivery.
  reviewMerge: ReviewMerge;
};
export type Delivered = { feature: string; branch: string; sha: string; brief?: string };

// Whether a feature's pages are judged on a rendered page: its brief names a ui or ux review.
export function needsRender(brief: string): boolean {
  const types = parseReviews(brief);
  return types.includes('ui') || types.includes('ux');
}
type Merge = { status: 'merged'; candidate: string; sameTree: boolean } | { status: 'conflict'; files: string[] } | { status: 'already integrated'; integration: string } | { status: undefined; error: string };
type Sandbox = { id: string; status: string; phases: Record<string, string>; failureLog?: string; address: string; renderAddress?: string; error?: string; expiresAt: number };
type Verdict = { verdict: 'pass' | 'fail' | 'unsure'; passed: number; failed: { behaviour: string; observed: { status: number | null; body: string } }[]; unsure: string[]; answered?: number; error?: string; kind?: string };
type Report = (event: string, fields: object) => void;
type Checked = { passed: string; evidence?: object } | { outcome: string } | { feedback: string; sandboxFailed?: true } | { undecided: string[]; passedCount: number };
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
// `review` is the review of the delivered commit; it always resolves, and only in judge mode was it waited on.
// `history` is the feedback sent back each round that needed rework, oldest first; empty when the feature delivered on its first attempt.
type Delivery = { delivered: boolean; rounds: number; text: string; branch?: string; sha?: string; review?: Promise<ReviewOutcome>; history?: string[] };
const MAX_SETTLED_TEXT_CHARS = 2000;

export type JourneyListing = { journeys: { name: string; features: string[] }[]; refused: { name: string; unknown: string[]; reason?: string }[] };
// One run's end-to-end state: the journeys listed on the first wave, and the names already judged.
export type E2eState = { listing?: Promise<{ listing: JourneyListing } | { error: string }>; judged: Set<string> };
export type E2eDeps = { list: () => Promise<JourneyListing>; judge: (journeys: JourneyListing['journeys'], wave: number) => Promise<string[]> };

const NO_SPECIFICATION = 'No specification found: the conversation has no user message to read it from.';

// The end-to-end text of one settled wave; never rejects. Nothing here blocks or reworks a feature.
export async function e2eAfterWave(state: E2eState, deps: E2eDeps, wave: number, features: string[], integrated: string[], last: boolean): Promise<string> {
  try {
    const first = !state.listing;
    state.listing ??= deps.list().then((listing) => ({ listing }), (error) => ({ error: messageOf(error) }));
    const listed = await state.listing;
    if ('error' in listed) return first ? `Wave ${wave}:\n- journeys: ${listed.error}` : '';
    const { journeys, refused } = listed.listing;
    const lines: string[] = [];
    if (wave === 1) {
      for (const entry of refused) {
        lines.push(`- ${entry.name}: refused: names unknown feature ${entry.unknown.length ? entry.unknown.join(', ') : (entry.reason ?? 'no reason given')}`);
      }
    }
    const covered = (journey: { features: string[] }) => journey.features.every((feature) => integrated.includes(feature));
    const fresh = journeys.filter((journey) => !state.judged.has(journey.name));
    const toJudge = fresh.filter((journey) => covered(journey) && (last || journey.features.some((feature) => features.includes(feature))));
    for (const journey of toJudge) state.judged.add(journey.name);
    const judged = toJudge.length === 0 ? [] : await deps.judge(toJudge, wave).catch((error) => toJudge.map((journey) => `- ${journey.name}: ${messageOf(error)}`));
    lines.push(...judged);
    if (last) {
      for (const journey of fresh) {
        if (!covered(journey)) lines.push(`- ${journey.name}: not run: ${journey.features.find((feature) => !integrated.includes(feature))} not integrated`);
      }
    }
    return lines.length ? `Wave ${wave}:\n${lines.join('\n')}` : '';
  } catch (error) {
    return `Wave ${wave}:\n- journeys: ${messageOf(error)}`;
  }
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

// `ask` is the call to the planner and the coders; a parameter so tests can replace it. `skillModel` reuses the advisor's model: unset, the lesson loop is off.
export function orchestratorExtension(peers: Peers, report: Report, reviewWaitMs = REVIEW_WAIT_MS, ask: typeof askAgent = askAgent, dataDir: string = DATA_DIR, models?: Models, skillModel?: ModelSpec) {
  // The planner's reply of each run, kept so a restarted process can still deliver the plan's briefs.
  // Lessons distilled from past rounds, shared by every coder replica and the planner through the orchestrator; loaded once, lazily.
  const skillsPath = join(dataDir, 'skills.json');
  let skillsLoaded: Promise<SkillSet> | undefined;
  const skillSet = () => (skillsLoaded ??= loadSkillSet(skillsPath));
  // After a feature needed rework, distills at most one durable lesson per role from what went wrong. Fired without
  // awaiting: a full model call on this path would add to every reworked feature's critical path, and time to
  // feature is what the orchestrator is judged on; never blocks or fails the feature.
  async function noteLessons(feature: string, brief: string, delivery: Delivery): Promise<void> {
    if (!models || !skillModel || !delivery.history?.length) return;
    try {
      const current = await skillSet();
      await applyLesson(models, skillModel, { feature, brief, feedbackRounds: delivery.history, outcome: delivery.text }, current, skillsPath);
    } catch (error) {
      report('lessons failed', { feature, error: String(error) });
    }
  }
  // All state is per run, keyed by the run's conversation id.
  // Reviews run alongside integration; the run report waits for them.
  const reviews = new Map<string, Map<string, Promise<ReviewOutcome>>>();
  // The briefs and skeleton of each run's latest plan.
  const briefs = new Map<string, Map<string, string>>();
  const skeletons = new Map<string, SkeletonFile[]>();
  const designs = new Map<string, string>();
  const reviewsOf = (run: string) => {
    let mine = reviews.get(run);
    if (!mine) reviews.set(run, (mine = new Map()));
    return mine;
  };
  const plans = { briefs, skeletons, designs };
  const e2e = new Map<string, E2eState>();
  // The latest result of every feature of each run and the order the features were delivered in.
  const results = new Map<string, Map<string, FeatureResult>>();
  const deliveryOrder = new Map<string, string[]>();
  const resultsOf = (run: string) => {
    let mine = results.get(run);
    if (!mine) results.set(run, (mine = new Map()));
    return mine;
  };
  const record = (run: string, feature: string, result: FeatureResult) => {
    resultsOf(run).set(feature, result);
    let order = deliveryOrder.get(run);
    if (!order) deliveryOrder.set(run, (order = []));
    if (result.delivered && !order.includes(feature)) order.push(feature);
  };
  const isFactoryFailure = (result: FeatureResult) => result.isError && !result.delivered;
  const reportSettled = (run: string, feature: string, result: FeatureResult) => {
    const passed = result.delivered && result.integrated;
    report('feature settled', { run, feature, passed, branch: result.branch, sha: result.sha, text: result.text.slice(0, MAX_SETTLED_TEXT_CHARS) });
  };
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
      if (!specification) return outcome(NO_SPECIFICATION, true);
      const run = String(api.conversationId);
      const taskId = String(api.taskId);
      if (briefs.has(run)) return outcome('deliver_plan already ran in this run', true);
      results.delete(run);
      deliveryOrder.delete(run);
      try {
        const plannerNotes = models && skillModel ? renderSkills((await skillSet()).planner) : '';
        const request = `${plannerNotes}${specification}\n\nPlan id: ${run}`;
        const text = await deliverPlan({
          reply: ask(peers.plannerUrl, `${taskId}-plan`, request, 'plan'),
          subscribe: (accept) => {
            waitingPlans.set(run, accept);
            return () => void (waitingPlans.get(run) === accept && waitingPlans.delete(run));
          },
          subscribeSkeleton: (accept) => {
            waitingSkeletons.set(run, accept);
            return () => void (waitingSkeletons.get(run) === accept && waitingSkeletons.delete(run));
          },
          checkSkeleton: (files) => new Factory(peers, `${taskId}-skeleton`, report).checkSkeleton(files),
          installSkeleton: (files) => new Factory(peers, `${taskId}-skeleton`, report).installSkeleton(files),
          designRequested: () => requestedDesigns.has(run),
          scenariosMissing: async (features) => {
            try {
              return await new Factory(peers, `${taskId}-scenarios`, report).scenariosMissing(features);
            } catch (error) {
              report('scenario check failed', { run, error: messageOf(error) });
              throw error;
            }
          },
          brief: (feature, outline, attempt) => {
            // A standalone write_brief call ends its turn with no accompanying model text, so the A2A task's own
            // answer is always empty: the planner publishes the rendered brief over HTTP instead, keyed by this id.
            const id = `${taskId}-brief-${feature}${attempt ? `-retry${attempt}` : ''}`;
            const { promise: published, resolve: resolvePublished } = Promise.withResolvers<string>();
            waitingPlans.set(id, (_heading, text) => resolvePublished(text));
            const reply = ask(peers.plannerUrl, id, `${plannerNotes}${specification}\n\nOutline:\n${outline}\n\nFeature: ${feature}\n\nBrief id: ${id}`, 'brief');
            return Promise.race([published, reply]).finally(() => waitingPlans.delete(id));
          },
          deliver: (feature, brief) => deliverOne(run, taskId, feature, brief),
          store: async (plan, skeleton) => storePlan(plans, run, plan, skeleton),
          integrate: (features) => runFinalIntegration(withBriefs(run, features), { factory: new Factory(peers, `${taskId}-integration`, report), reviews: reviewsOf(run), reviewWaitMs }),
          settled: (feature, result) => {
            reportSettled(run, feature, result);
            record(run, feature, result);
          },
          waveSettled: async (wave, features, integrated, last, planFeatures) => {
            report('wave settled', { run, wave, features, integrated });
            let state = e2e.get(run);
            if (!state) e2e.set(run, (state = { judged: new Set() }));
            const factory = new Factory(peers, `${taskId}-e2e`, report);
            return e2eAfterWave(state, {
              list: () => factory.listJourneys(planFeatures),
              judge: (journeys, wave) => factory.judgeJourneys(run, wave, journeys.map(({ name, features }) => ({ name, render: features.some((feature) => needsRender(briefText(run, feature) ?? '')) }))),
            }, wave, features, integrated, last);
          },
        });
        return outcome(await redeliverFactoryFailures(run, taskId, text));
      } catch (error) {
        report('planning failed', { error: String(error) });
        return outcome(`The planner failed: ${error}`, true);
      } finally {
        requestedDesigns.delete(run);
        outlinedPlans.delete(run);
        e2e.delete(run);
      }
    },
  });
  return defineExtension({ name: 'orchestrator', tools: [deliverAll], hooks: [hook(ToolTask, { beforeTool: fillSpecification })] });

  // Delivers once more every feature whose outcome says the factory failed, not the code, then integrates those that were delivered.
  // Features blocked by a dependency and features the code failed stay as reported. The suffix keeps message ids apart: a coder answers a repeated id with its first reply.
  async function redeliverFactoryFailures(run: string, taskId: string, planText: string): Promise<string> {
    const failed = [...resultsOf(run)].filter(([, result]) => isFactoryFailure(result)).flatMap(([feature]) => {
      const stored = briefFor(briefs.get(run), feature, skeletons.get(run), designs.get(run));
      // A brief the plan cannot render stays as reported: delivering it again would fail the same way.
      return 'brief' in stored ? [{ feature, brief: stored.brief }] : [];
    });
    if (failed.length === 0) return planText;
    const lines = await Promise.all(failed.map(async ({ feature, brief }) => {
      const result = await deliverOne(run, `${taskId}-redeliver`, feature, brief);
      reportSettled(run, feature, result);
      record(run, feature, result);
      return `${feature}: ${result.text}`;
    }));
    const sections = [planText, `Redelivered after a factory failure:\n${lines.join('\n\n')}`];
    if (failed.some(({ feature }) => resultsOf(run).get(feature)?.delivered)) sections.push(`Integration of the redelivered features:\n${await integrateDelivered(run, taskId)}`);
    return sections.join('\n\n');
  }

  function briefText(run: string, feature: string): string | undefined {
    const stored = briefFor(briefs.get(run), feature, skeletons.get(run), designs.get(run));
    return 'brief' in stored ? stored.brief : undefined;
  }

  function withBriefs(run: string, features: Delivered[]): Delivered[] {
    return features.map((delivered) => ({ ...delivered, brief: delivered.brief ?? briefText(run, delivered.feature) }));
  }

  // Merges every delivered feature of the run into integration in delivery order and has the judge check them.
  async function integrateDelivered(run: string, taskId: string): Promise<string> {
    const features: Delivered[] = [];
    for (const feature of deliveryOrder.get(run) ?? []) {
      const result = resultsOf(run).get(feature);
      if (result?.delivered && result.branch && result.sha) features.push({ feature, branch: result.branch, sha: result.sha });
    }
    try {
      return await runFinalIntegration(withBriefs(run, features), { factory: new Factory(peers, `${taskId}-integration`, report), reviews: reviewsOf(run), reviewWaitMs });
    } catch (error) {
      report('integration failed', { error: String(error) });
      return `The factory failed, not the code: ${error}`;
    }
  }

  // Delivers one brief and merges it onto integration, reworking a conflict once; never throws.
  async function deliverOne(run: string, taskId: string, feature: string, brief: string): Promise<FeatureResult> {
    const askAPerson = (question: PendingQuestion) => askPerson(question, humanTimeoutMs());
    const coderNotes = models && skillModel ? renderSkills((await skillSet()).coder) : '';
    const factory = new Factory(peers, `${taskId}-${feature}`, report, ask, askAPerson, coderNotes);
    try {
      const { delivery, integration } = await deliverReviewMerge(run, factory, feature, brief);
      const rework = integration?.rework[feature];
      if (!rework || !delivery.branch) {
        const text = integration ? `${delivery.text}\n\nIntegration:\n${integration.text}` : delivery.text;
        return { text, isError: false, delivered: delivery.delivered, integrated: integration?.integrated ?? false, branch: delivery.branch, sha: delivery.sha };
      }
      // Parallel features that edit one file conflict at merge time; the coder reworks it here, without an orchestrator turn.
      report('integration rework', { feature, from: delivery.branch });
      const reworker = new Factory(peers, `${taskId}-${feature}-rework`, report, ask, askAPerson, coderNotes);
      const { delivery: redelivery, integration: reintegration } = await deliverReviewMerge(run, reworker, feature, brief, { feedback: rework, startFrom: delivery.branch });
      const firstIntegration = `First integration:\n${integration.text}`;
      const text = `${firstIntegration}\n\nReworked: ${redelivery.text}${reintegration ? `\n\nIntegration:\n${reintegration.text}` : ''}`;
      return { text, isError: false, delivered: redelivery.delivered, integrated: reintegration?.integrated ?? false, branch: redelivery.branch, sha: redelivery.sha };
    } catch (error) {
      report('delivery failed', { feature, error: String(error) });
      return { text: `The factory failed, not the code: ${error}`, isError: true, delivered: false, integrated: false };
    }
  }

  // The one delivery sequence: the coder's rounds and review, the lessons noted from them, then the merge onto integration.
  async function deliverReviewMerge(run: string, factory: Factory, feature: string, brief: string, rework?: Rework): Promise<{ delivery: Delivery; integration: Integration | undefined }> {
    const delivery = await factory.deliver(feature, brief, feature, rework);
    if (delivery.review) reviewsOf(run).set(feature, delivery.review);
    report('delivered', { feature, delivered: delivery.delivered, rounds: delivery.rounds, ...(rework && { rework: true }) });
    void noteLessons(feature, brief, delivery);
    return { delivery, integration: await integrateDelivery(factory, feature, delivery) };
  }

  // Judging waits for the integration of redelivered features: the delivered branch was judged already, and a merge that changes it is rebuilt.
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
  // Rendered lessons prepended to the first round's request only; later rounds carry round-specific feedback instead.
  private readonly coderNotes: string;

  constructor(peers: Peers, runId: string, report: Report, ask: typeof askAgent = askAgent, askPerson?: (question: PendingQuestion) => Promise<PersonAnswer | undefined>, coderNotes = '') {
    this.ask = ask;
    this.askPerson = askPerson;
    this.peers = peers;
    this.runId = runId;
    this.report = report;
    this.coderNotes = coderNotes;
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
    // Feedback sent back each round that needed rework, oldest first: the raw material a lesson is distilled from.
    // Seeded with the incoming feedback so a rework resumed from an earlier attempt (a merge conflict, a disputed
    // review) still counts as something to learn from, even if this round succeeds outright.
    const history: string[] = feedback ? [feedback] : [];
    // The commit whose last build failed in the sandbox, and the commits already rebuilt unchanged: each is rebuilt once.
    let failedBuild: string | undefined;
    const rebuilt = new Set<string>();
    const sendBack = (text: string) => {
      feedback = text;
      history.push(text);
    };
    for (let round = firstRound; round <= MAX_ROUNDS; round++) {
      const handedOver = round === firstRound && startFrom !== branch ? startFrom : undefined;
      const request = coderRequest(feature, brief, feedback, handedOver, round === firstRound ? this.coderNotes : undefined);
      const reply = await this.ask(coder.url, `${this.runId}-${round}`, request, feature);
      const sha = await this.tip(branch);
      this.report('coded', { feature, round, sha, coder: coder.name });
      const rebuild = sha !== null && sha === lastDelivered && sha === failedBuild && !rebuilt.has(sha);
      if (rebuild) {
        rebuilt.add(sha);
        this.report('rebuilding unchanged commit', { feature, round, sha });
      }
      const idle = !sha || (sha === lastDelivered && !rebuild);
      if (idle && round < MAX_ROUNDS) {
        sendBack('The round ended without a new commit on the branch. Commit and push your work with git_push and a commit message.');
        continue;
      }
      if (idle) {
        const text = `Not delivered: in round ${round} the coder pushed no new commit. Its reply:\n${reply}`;
        return { delivered: false, rounds: round, text, branch, history };
      }
      lastDelivered = sha;
      let checked = await this.check(scenarioSet, `${branch} at ${sha}`, sha, brief, branch, rebuild ? REBUILD_TAG : undefined);
      failedBuild = 'sandboxFailed' in checked ? sha : undefined;
      if ('feedback' in checked) {
        sendBack(checked.feedback);
        continue;
      }
      if ('outcome' in checked) return { delivered: checked.outcome.startsWith('Delivered'), rounds: round, text: checked.outcome, branch, sha, history };
      if ('undecided' in checked) {
        const commit = `${branch} at ${sha}`;
        const answer = await this.consult({ feature, commit, scenarios: checked.undecided }, round, sha);
        if ('stop' in answer) return { delivered: false, rounds: round, text: answer.stop, branch, sha, history };
        if ('fail' in answer) {
          sendBack(answer.fail);
          continue;
        }
        // A pass delivers the commit as a judge pass would.
        checked = { passed: `Delivered ${commit}: ${checked.passedCount} acceptance scenarios pass.` };
      }
      // Advisory: started, not awaited, so a review that rejects or never settles cannot change the delivery.
      const reviewing = this.review(work, sha, checked.passed, checked.evidence);
      const review = reviewing.then((reviewed) => reviewed.review ?? failedReview('the review returned no outcome'), failedReview);
      if (this.peers.reviewMerge !== 'advisory') {
        const gate = await this.reviewGate(feature, branch, sha, round, reviewing);
        if (gate && 'stop' in gate) return { delivered: false, rounds: round, text: gate.stop, branch, sha, history };
        if (gate) {
          sendBack(gate.feedback);
          continue;
        }
      }
      return { delivered: true, rounds: round, text: checked.passed, branch, sha, review, history };
    }
    return { delivered: false, rounds: MAX_ROUNDS, text: `Not delivered after ${MAX_ROUNDS} rounds, last at ${branch}. Last feedback:\n${feedback}`, branch, history };
  }

  // Judge mode: the merge waits for the review. `stop` when a person gave no answer on disputed findings, `feedback` to send the coder back, undefined to go on.
  private async reviewGate(feature: string, branch: string, sha: string, round: number, reviewing: ReturnType<Factory['review']>): Promise<{ stop: string } | { feedback: string } | undefined> {
    const { rework, disputed } = await reviewing.catch(() => ({ rework: undefined, disputed: undefined }));
    if (disputed) {
      const answer = await this.consult({ feature, commit: `${branch} at ${sha}`, findings: disputed }, round, sha, 'review');
      if ('stop' in answer) return answer;
      if ('fail' in answer) return { feedback: `${answer.fail}\n\nDisputed findings:\n${disputed.map((finding) => `- ${finding}`).join('\n')}` };
      return undefined;
    }
    if (rework === undefined) return undefined;
    this.report('review sent back', { feature, round, sha });
    return { feedback: rework };
  }

  // Asks the person: `stop` when no answer came, `fail` with the note when the commit is rejected, else a pass.
  private async consult(question: PendingQuestion, round: number, sha: string, kind?: 'review'): Promise<{ stop: string } | { fail: string } | { pass: true }> {
    const answer = await this.askPerson?.(question);
    if (!answer) return { stop: stopText(question) };
    this.report('person answered', { feature: question.feature, round, sha, verdict: answer.verdict, ...(kind && { kind }) });
    return answer.verdict === 'fail' ? { fail: answer.note?.trim() || 'The person rejected the commit.' } : { pass: true };
  }

  private tip(branch: string): Promise<string | null> {
    return branchTip(this.peers.codeRepo, branch);
  }

  private async check(feature: string, commit: string, sha: string, brief?: string, branch?: string, tag?: string): Promise<Checked> {
    const built = () => ({ passed: `Delivered ${commit}: the build, with the repository's own tests, passes. The app serves nothing, so the judge checked nothing.` });
    const base = branch === undefined ? undefined : await this.baseOf(feature, branch);
    const render = brief !== undefined && needsRender(brief);
    let ran = false;
    const result = await this.withSandbox<Checked>(sha, tag, feature, async (sandbox) => {
      ran = true;
      const verdict = await this.judgeAndRebuild(feature, sha, sandbox.address, sandbox.renderAddress, render);
      if ('feedback' in verdict) return verdict;
      if (verdict.error) return { outcome: `Stopped: the judge could not check ${feature}: ${verdict.error}` };
      if (verdict.verdict === 'unsure' && this.askPerson) return { undecided: verdict.unsure, passedCount: verdict.passed };
      if (verdict.verdict === 'pass') {
        const passed = `Delivered ${commit}: ${verdict.passed} acceptance scenarios pass.`;
        const evidence = brief === undefined ? undefined : await this.inspect(feature, sha, sandbox, brief, verdict);
        const parsed = parseEvidence(evidence);
        const blocking = typeof parsed === 'string' ? [] : blockingViolations(parsed);
        if (blocking.length) return { feedback: `The accessibility check (axe-core) found violations that block the merge:\n${blocking.map((line) => `- ${line}`).join('\n')}\nFix them and push again.` };
        return evidence ? { passed, evidence } : { passed };
      }
      if (verdict.verdict === 'unsure') return { outcome: stopText({ feature, commit, scenarios: verdict.unsure }) };
      return { feedback: `The acceptance check found these behaviours missing or wrong:\n${verdict.failed.map(failedLines).join('\n')}` };
    }, { built: () => {
      ran = true;
      return built();
    }, base, render });
    // Neither callback ran and a feedback came back: the sandbox itself failed.
    return 'feedback' in result && !ran ? { feedback: result.feedback, sandboxFailed: true } : result;
  }

  // What a feature changed is measured against the integration state it builds on: the newest commit it shares with the integration branch (main while there is none).
  // When that cannot be computed, the whole difference to the integration tip stands in: more files than the feature changed, never fewer.
  private async baseOf(feature: string, branch: string): Promise<string | undefined> {
    const integration = (await this.tip(INTEGRATION)) === null ? 'main' : INTEGRATION;
    try {
      return await mergeBase(this.peers.codeRepo, branch, integration);
    } catch (error) {
      this.report('merge base failed', { feature, branch, error: String(error).slice(0, MAX_REVIEW_ERROR_CHARS) });
      return (await this.tip(integration)) ?? undefined;
    }
  }

  // The one place a sandbox lives: run it, report it, answer a failed build with its feedback, refuse a status that is neither ready nor built, and destroy it however `use` ends.
  // `use` sees a ready sandbox; a built one goes to `options.built`, which a caller without it treats as an unexpected end.
  private async withSandbox<T>(sha: string, tag: string | undefined, feature: string, use: (sandbox: Sandbox) => Promise<T>, options: { extra?: object; base?: string; deadline?: number; render?: boolean; built?: (sandbox: Sandbox) => T | Promise<T> } = {}): Promise<T | { feedback: string }> {
    const sandbox = await this.runSandbox(sha, tag, options.base, options.deadline, options.render);
    this.report('sandbox', { feature, sha, status: sandbox.status, phases: sandbox.phases, ...options.extra, ...(sandbox.status === 'failed' ? { failureLog: sandbox.failureLog } : {}) });
    try {
      if (sandbox.status === 'failed') return { feedback: buildFeedback(sandbox) };
      if (sandbox.status === 'built' && options.built) return await options.built(sandbox);
      if (sandbox.status !== 'ready') throw new Error(`sandbox ${sandbox.id} ended ${sandbox.status}`);
      return await use(sandbox);
    } finally {
      await this.destroy(sandbox);
    }
  }

  // Screenshots and axe violations of the brief's pages, only for ui or ux reviews; a failure is reported and the review goes on without them.
  // It starts only when the app is serving: the judge's requests were answered, or with no scenarios, GET / answers.
  private async inspect(feature: string, sha: string, sandbox: Sandbox, brief: string, verdict: Verdict): Promise<object | undefined> {
    if (!needsRender(brief)) return undefined;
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
  private async judgeAndRebuild(feature: string, sha: string, address: string, renderAddress?: string, render?: boolean): Promise<Verdict | { feedback: string }> {
    const first = await this.judgeAttempt(feature, sha, address, false, renderAddress);
    if (!first.failed) return first.verdict as Verdict;
    return this.withSandbox<Verdict>(sha, REJUDGE_TAG, feature, async (rebuilt) => {
      const second = await this.judgeAttempt(feature, sha, rebuilt.address, true, rebuilt.renderAddress);
      if (second.verdict) return second.verdict;
      throw second.error;
    }, { extra: { rebuild: true }, render });
  }

  private async judgeAttempt(feature: string, sha: string, address: string, rebuild: boolean, renderAddress?: string): Promise<{ verdict?: Verdict; error?: unknown; failed: boolean }> {
    try {
      const verdict = await this.askJudge(feature, address, renderAddress);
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
      const failed = failedReview(error);
      this.report('review failed', { feature: work.feature, sha, error: failed.error });
      return { outcome: `${passed}\nCode review failed, so it gave no findings: ${failed.error}`, review: failed };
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
    const items: string[] = Array.isArray(review.findings) ? review.findings : [];
    const mode = this.peers.reviewMerge;
    const approved = mode === 'judge' ? review.judged?.approved === true : review.approved;
    let rework: string | undefined;
    const judged = review.judged;
    const disputed = mode === 'judge' && judged?.unsure === true && Array.isArray(judged.disputed) && judged.disputed.length > 0 && judged.disputed.every((line) => typeof line === 'string') ? judged.disputed : undefined;
    if (!approved && mode === 'judge' && !disputed) rework = typeof review.judged?.findings === 'string' && review.judged.findings.trim() ? review.judged.findings : 'The review judge did not approve and gave no findings.';
    const findings: Finding[] = items.map((text) => ({ text, blocking: !approved }));
    const shown = JSON.stringify(items);
    const verdict = approved ? 'approved' : 'did not approve';
    const perType = (Array.isArray(review.reviews) ? review.reviews : []).map((entry) => {
      const list = Array.isArray(entry.findings) ? entry.findings : [];
      return `${entry.type}: ${entry.approved ? 'APPROVE' : 'REQUEST CHANGES'}\n${list.length ? list.join('\n') : 'no findings'}`;
    });
    const detail = perType.length ? `\nBy type:\n${perType.join('\n')}` : '';
    const outcome = `${passed}\nCode review (${mode}) ${verdict}. Its findings:\n${shown}${detail}`;
    return { outcome, review: { ran: true, approved, findings }, ...(rework !== undefined && { rework }), ...(disputed && { disputed }) };
  }

  // Puts the plan's shared files on integration; throws when the integrator refuses or fails.
  async installSkeleton(files: SkeletonFile[]): Promise<void> {
    const result = await this.call<{ written: string[]; unchanged: string[] }>(this.peers.integratorUrl, '/skeleton', { method: 'POST', body: JSON.stringify({ files }) });
    this.report('skeleton', result);
  }

  // The build feedback when the shared files, committed on integration as a candidate, do not build and start; undefined when they do.
  async checkSkeleton(files: SkeletonFile[]): Promise<string | undefined> {
    const { candidate } = await this.call<{ candidate: string }>(this.peers.integratorUrl, '/skeleton/candidates', { method: 'POST', body: JSON.stringify({ files }) });
    try {
      return await this.buildFailure(SKELETON_CHECK, candidate, Date.now() + SKELETON_CHECK_MS);
    } catch (error) {
      if (!(error instanceof SandboxTooSlow)) throw error;
      return `The build did not finish within ${SKELETON_CHECK_MS / MS_PER_SECOND} s: a build step or a test hangs, such as a test that starts the app and never stops it.`;
    }
  }

  async integrate(features: Delivered[]): Promise<Integration> {
    const { lines, rework, integrated, head } = await this.merge(features);
    if (!head) return { text: lines.join('\n'), rework };
    const judged = await this.judgeIntegration(integrated, head, new Map(features.map((delivered) => [delivered.feature, delivered.brief])));
    return { text: [...lines, ...judged].join('\n'), rework };
  }

  async merge(features: Delivered[]): Promise<Merged> {
    const merged: Merged = { lines: [], rework: {}, integrated: [] };
    for (const delivered of features) {
      const result = await oneIntegrationAtATime(() => this.integrateOne(delivered));
      merged.lines.push(`${delivered.feature}: ${result.text}`);
      if (result.rework) merged.rework[delivered.feature] = result.rework;
      if (!result.integration) continue;
      merged.integrated.push(delivered.feature);
      merged.head = result.integration;
    }
    return merged;
  }

  // The integrator refuses a candidate that integration moved past, and it is merged again; only a push to integration from outside causes that.
  private async integrateOne(delivered: Delivered): Promise<{ text: string; integration?: string; rework?: string }> {
    let refusal = '';
    for (let attempt = 1; attempt <= MERGE_ATTEMPTS; attempt++) {
      let merge: Merge;
      try {
        merge = await this.call<Merge>(this.peers.integratorUrl, '/merges', { method: 'POST', body: JSON.stringify(delivered) });
      } catch (error) {
        // A 409 names the shared skeleton files the candidate changes: the coder restores them.
        const conflict = conflictOf(error);
        if (conflict === undefined) throw error;
        return { text: `the integrator refused it: ${conflict}`, rework: `${conflict}. Restore them to their content on integration (call \`git_merge\` with integration, then check out their integration version) and commit.` };
      }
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
      const conflict = conflictOf(error);
      if (conflict === undefined) throw error;
      return { error: conflict };
    }
  }

  private async buildFailure(feature: string, candidate: string, deadline?: number): Promise<string | undefined> {
    const result = await this.withSandbox<undefined>(candidate, undefined, feature, async () => undefined, { built: () => undefined, deadline });
    return result?.feedback;
  }

  // One build of the head; every feature is judged at once, each on its own fresh app of it.
  private async judgeIntegration(features: string[], head: string, briefs: Map<string, string | undefined> = new Map()): Promise<string[]> {
    const judged = `Integration at ${head}, judged:`;
    if (features.length === 0) return [judged];
    const renders = features.map((feature) => needsRender(briefs.get(feature) ?? ''));
    const result = await this.withSandbox<string[]>(head, INTEGRATION_TAG, INTEGRATION, async (sandbox) => {
      const settled = await this.onFreshApps(sandbox, features.length, (app, index) => this.judgeOne(features[index], head, app, renders[index]));
      return [judged, ...fulfilled(settled)];
    }, { built: () => [`Integration at ${head} builds and passes its tests; the app serves nothing, so the judge checked nothing.`], render: renders.some(Boolean) });
    return Array.isArray(result) ? result : [`Integration at ${head} fails its build: ${result.feedback}`];
  }

  // A judged app keeps the state its scenarios created, so no two share one: the first runs on the sandbox's own app, the rest on apps the launcher starts on the same build.
  private onFreshApps<T>(sandbox: Sandbox, count: number, use: (app: Sandbox, index: number) => Promise<T>): Promise<PromiseSettledResult<T>[]> {
    const runs = Array.from({ length: count }, async (_, index) => use(index === 0 ? sandbox : await this.freshApp(sandbox, `a${index}`), index));
    return Promise.allSettled(runs);
  }

  // One tracked call for the whole wait; the app goes when its sandbox goes.
  private freshApp(sandbox: Sandbox, name: string): Promise<Sandbox> {
    return tracked(agentOf(this.peers.launcherUrl), 'app', () => this.polledApp(sandbox, name));
  }

  // Asking again answers the app's state, so the start request is also the poll.
  private async polledApp(sandbox: Sandbox, name: string): Promise<Sandbox> {
    const ask = () => this.request<Sandbox>(this.peers.launcherUrl, `/sandboxes/${sandbox.id}/apps`, { method: 'POST', body: JSON.stringify({ name }) });
    let app = await ask();
    while (app.status === 'starting') {
      if (Date.now() > sandbox.expiresAt) throw new Error(`app ${app.id} still starting at its sandbox's expiry`);
      await sleep(SANDBOX_POLL_MS);
      app = await ask();
    }
    if (app.status !== 'ready') throw new Error(`app ${app.id} ended ${app.status}${app.failureLog ? `: ${app.failureLog}` : ''}`);
    return app;
  }

  // The journeys the judge can run for these features, and those it refuses; a failed or malformed answer throws.
  async listJourneys(features: string[]): Promise<JourneyListing> {
    const answer = await this.call<Partial<JourneyListing> | null>(this.peers.judgeUrl, '/journeys', { method: 'POST', body: JSON.stringify({ features }) });
    const isNames = (value: unknown): value is string[] => Array.isArray(value) && value.every((name) => typeof name === 'string');
    const journeys = answer?.journeys;
    const refused = answer?.refused;
    if (!Array.isArray(journeys) || !journeys.every((entry) => typeof entry?.name === 'string' && isNames(entry.features))) throw new Error('the judge answered no list of journeys');
    if (!Array.isArray(refused) || !refused.every((entry) => typeof entry?.name === 'string' && isNames(entry.unknown))) throw new Error('the judge answered no list of refused journeys');
    return { journeys, refused };
  }

  // Judges the journeys on one build of the integration tip, each on its own fresh app, and returns their report lines in order; never throws.
  // The tag names the wave: two waves' journeys may judge the same tip at once.
  async judgeJourneys(run: string, wave: number, journeys: { name: string; render: boolean }[]): Promise<string[]> {
    const each = (line: (name: string) => string) => journeys.map((journey) => line(journey.name));
    try {
      const head = (await this.tip(INTEGRATION)) ?? (await this.tip('main'));
      if (!head) return each((name) => `- ${name}: no integration commit to judge`);
      const lines = await this.withSandbox<string[]>(head, `e2e-${wave}`, 'journeys', async (sandbox) => {
        const settled = await this.onFreshApps(sandbox, journeys.length, (app, index) => this.judgeJourney(run, journeys[index], head, app));
        return settled.map((outcome, index) => (outcome.status === 'fulfilled' ? outcome.value : `- ${journeys[index].name}: ${messageOf(outcome.reason)}`));
      }, { built: () => each((name) => `- ${name}: the app serves nothing, so the judge checked nothing`), render: journeys.some((journey) => journey.render) });
      return Array.isArray(lines) ? lines : each((name) => `- ${name}: fails the build: ${lines.feedback}`);
    } catch (error) {
      return each((name) => `- ${name}: ${messageOf(error)}`);
    }
  }

  private async judgeJourney(run: string, { name, render }: { name: string; render: boolean }, head: string, app: Sandbox): Promise<string> {
    const verdict = await this.call<Verdict>(this.peers.judgeUrl, '/verdicts', { method: 'POST', body: JSON.stringify({ journey: name, address: app.address, ...(render && { renderAddress: app.renderAddress }) }) });
    this.report('journey judged', { ...verdict, run, journey: name, sha: head });
    if (verdict.error) return `- ${name}: ${verdict.error}`;
    if (verdict.verdict === 'pass') return `- ${name}: pass, ${verdict.passed} passed`;
    return `- ${name}: ${verdict.verdict}; failing: ${[...verdict.failed.map(({ behaviour }) => behaviour), ...verdict.unsure].join('; ')}`;
  }

  private async judgeOne(feature: string, head: string, app: Sandbox, render: boolean): Promise<string> {
    const verdict = await this.askJudge(feature, app.address, render ? app.renderAddress : undefined);
    this.report('judged', { feature, sha: head, ...verdict });
    return `- ${feature}: ${verdict.error ? `judge error: ${verdict.error}` : `${verdict.verdict}, ${verdict.passed} passed${verdict.failed.length ? `; failing: ${verdict.failed.map(({ behaviour }) => behaviour).join('; ')}` : ''}`}`;
  }

  // One tracked call for the whole wait: the polls beneath it would log a line each second.
  private runSandbox(sha: string, tag?: string, base?: string, deadline = Infinity, render?: boolean): Promise<Sandbox> {
    return tracked(agentOf(this.peers.launcherUrl), 'sandbox', () => this.polledSandbox(sha, tag, base, deadline, render));
  }

  // A SHA's sandbox may still be shutting down from an earlier check of the same SHA; ask again once it is gone.
  private async polledSandbox(sha: string, tag?: string, base?: string, deadline = Infinity, render?: boolean): Promise<Sandbox> {
    const body = JSON.stringify({ sha, observer: this.peers.observer, ...(tag && { tag }), ...(base && { base }), ...(render && { render: true }) });
    let sandbox = await this.request<Sandbox>(this.peers.launcherUrl, '/sandboxes', { method: 'POST', body });
    while (sandbox.status === 'destroying' || PENDING_STATUSES.has(sandbox.status)) {
      if (!sandbox.id) throw new Error(`launcher refused the sandbox: ${sandbox.error}`);
      if (Date.now() > sandbox.expiresAt) {
        await this.destroy(sandbox, EXPIRY_DELETE_MS);
        throw new Error(`sandbox ${sandbox.id} still ${sandbox.status} at its expiry`);
      }
      if (Date.now() > deadline) {
        await this.destroy(sandbox, EXPIRY_DELETE_MS);
        throw new SandboxTooSlow(`sandbox ${sandbox.id} still ${sandbox.status} at the caller's deadline`);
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

  // The features the judge has no scenario file for; a non-2xx answer, a network error or an unreadable answer throws.
  async scenariosMissing(features: string[]): Promise<string[]> {
    const answer = await this.call<{ missing?: unknown }>(this.peers.judgeUrl, '/scenarios', { method: 'POST', body: JSON.stringify({ features }) });
    if (!Array.isArray(answer?.missing) || !answer.missing.every((name) => typeof name === 'string')) throw new Error('the judge answered no list of missing features');
    return answer.missing;
  }

  private askJudge(feature: string, address: string, renderAddress?: string): Promise<Verdict> {
    return this.call<Verdict>(this.peers.judgeUrl, '/verdicts', { method: 'POST', body: JSON.stringify({ feature, address, renderAddress }) });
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

// The { error } text of a 409 reply, or undefined when the failure is anything else.
function conflictOf(error: unknown): string | undefined {
  const { status, reply } = error as { status?: number; reply?: { error?: unknown } };
  return status === 409 && typeof reply?.error === 'string' ? reply.error : undefined;
}

// beforeTool hook: fills deliver_plan's `specification` from the conversation's first user message; other calls pass untouched.
export async function fillSpecification(call: { name: string }, api: EntriesApi, context: EntriesContext): Promise<{ arguments: { specification: string } } | { block: string } | undefined> {
  if (call.name !== 'deliver_plan') return undefined;
  const specification = await firstUserText(api, context);
  return specification === undefined ? { block: NO_SPECIFICATION } : { arguments: { specification } };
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

// The values in order; the first rejection, in order, throws.
function fulfilled<T>(settled: PromiseSettledResult<T>[]): T[] {
  return settled.map((outcome) => {
    if (outcome.status === 'rejected') throw outcome.reason;
    return outcome.value;
  });
}

// `startFrom` is another coder's branch holding the attempt to rework, when the work changed hands.
export function coderRequest(feature: string, brief: string, feedback: string, startFrom?: string, notes = ''): string {
  const request = `${notes}Feature: ${feature}\n\n${brief}`;
  if (!feedback) return request;
  const attempt = startFrom
    ? `Another coder's last attempt is on \`${startFrom}\`: call \`git_checkout\` with \`from: "${startFrom}"\` to continue it.`
    : 'The branch already holds your last attempt.';
  return `${request}\n\n## Rework\n\n${attempt} The factory checked it:\n\n${feedback}`;
}

class SandboxTooSlow extends Error {}

// Integrations wait for one another: a candidate built while another one is promoted is refused as stale, then merged and built again.
let integrationQueue: Promise<unknown> = Promise.resolve();
function oneIntegrationAtATime<T>(integrate: () => Promise<T>): Promise<T> {
  const run = integrationQueue.then(integrate);
  integrationQueue = run.catch(() => undefined);
  return run;
}

// A fetch that fails is the factory's fault (token, network), so it is thrown instead of sent to the coder as feedback.
function failedLines({ behaviour, observed }: Verdict['failed'][number]): string {
  if (observed.status === null) return `- ${behaviour}\n  No response came`;
  return `- ${behaviour}\n  The app answered ${observed.status}\n  \`\`\`\n${observed.body.slice(0, 600)}\n  \`\`\``;
}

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
