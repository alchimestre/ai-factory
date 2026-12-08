import { setTimeout as sleep } from 'node:timers/promises';
import { defineExtension, defineTool, type ToolExecutionResult } from '@earendil-works/pi-durable';
import { arr, obj, oneOf, opt, str } from '@earendil-works/pi-schema';
import { askAgent, FEATURE_PATTERN, INTEGRATION } from './coder.ts';
import type { Review } from './reviewer.ts';

const MAX_ROUNDS = 3;
const SANDBOX_POLL_MS = 5_000;
const SANDBOX_DEADLINE_MS = 2_400_000;
const PENDING_STATUSES = new Set(['fetching', 'building', 'starting']);
const FULL_SHA = /\b[0-9a-f]{40}\b/g;

export type Pace = 'normal' | 'fast';
export type Peers = {
  coders: Record<Pace, CoderPool>;
  plannerUrl: string;
  reviewerUrl: string;
  integratorUrl: string;
  judgeUrl: string;
  launcherUrl: string;
  observer: string;
};
export type Delivered = { feature: string; branch: string; sha: string };
type Merge = { status: 'merged'; candidate: string } | { status: 'conflict'; files: string[] } | { status: 'already integrated'; integration: string } | { status: undefined; error: string };
type Sandbox = { id: string; status: string; phases: Record<string, string>; buildLog?: string; address: string; error?: string };
type Verdict = { verdict: 'pass' | 'fail' | 'unsure'; passed: number; failed: string[]; unsure: string[]; error?: string };
type Report = (event: string, fields: object) => void;
type Attempt = Delivery & { feedback?: string; branch?: string };
type Checked = { passed: string } | { outcome: string } | { feedback: string };
type Work = { feature: string; brief: string; scenarioSet: string; startFrom?: string };
type Rework = { feedback: string; startFrom: string };
export type Integration = { text: string; rework: Record<string, string> };
export type Delivery = { delivered: boolean; rounds: number; text: string; branch?: string; sha?: string };

export function orchestratorExtension(peers: Peers, report: Report) {
  // Integration is one branch: a merge built while another promotes is refused, so integrations queue.
  const oneIntegrationAtATime = serializer();
  const plan = defineTool({
    name: 'plan_features',
    description: 'Send the specification to the planner. Returns the features in delivery order, each with its pace and brief, '
      + 'then the planner\'s assumptions and the features it found too large. Takes minutes.',
    parameters: obj({ specification: str({ description: 'The specification from the operator, unchanged' }) }),
    replay: 'safe',
    execute: async ({ specification }, api) => {
      try {
        return outcome(await askAgent(peers.plannerUrl, `${api.taskId}-plan`, specification));
      } catch (error) {
        report('planning failed', { error: String(error) });
        return outcome(`The planner failed: ${error}`, true);
      }
    },
  });
  const deliver = defineTool({
    name: 'deliver_feature',
    description: `Deliver one feature: the coder implements the brief, the sandbox builds and tests it, the judge checks it, `
      + `a reviewer reads the diff, and failures and blocking findings go back to the coder, up to ${MAX_ROUNDS} rounds. `
      + 'A delivered feature is then merged onto integration. Deliveries run in parallel on separate coders, which can ask '
      + 'each other and merge each other\'s branches. Returns the outcome. Takes minutes.',
    parameters: obj({
      feature: str({ description: 'Feature name from the specification: lowercase letters, digits and dashes' }),
      brief: str({ description: 'The spec the coder works from: objective, interface, acceptance criteria, boundaries, project facts' }),
      pace: opt(oneOf(['normal', 'fast'], {
        description: 'fast: a quicker, costlier coder, for a person waiting live or a feature the rest is waiting on. Default normal.',
      })),
    }),
    replay: 'safe',
    execute: async ({ feature, brief, pace = 'normal' }, api) => {
      if (!FEATURE_PATTERN.test(feature)) return outcome(`feature must match ${FEATURE_PATTERN.source}`, true);
      const factory = new Factory(peers, `${api.taskId}-${feature}`, report);
      try {
        const delivery = await factory.deliver(feature, brief, feature, pace);
        report('delivered', { feature, pace, delivered: delivery.delivered, rounds: delivery.rounds });
        const integration = await integrateDelivery(factory, feature, delivery);
        const rework = integration?.rework[feature];
        if (!rework || !delivery.branch) return outcome(integration ? `${delivery.text}\n\nIntegration:\n${integration.text}` : delivery.text);
        // Parallel features that edit one file conflict at merge time; the coder reworks it here, without an orchestrator turn.
        report('integration rework', { feature, from: delivery.branch });
        const reworker = new Factory(peers, `${api.taskId}-${feature}-rework`, report);
        const redelivery = await reworker.deliver(feature, brief, feature, pace, { feedback: rework, startFrom: delivery.branch });
        report('delivered', { feature, pace, delivered: redelivery.delivered, rounds: redelivery.rounds, rework: true });
        const reintegration = await integrateDelivery(reworker, feature, redelivery);
        const first = `First integration:\n${integration.text}`;
        return outcome(`${first}\n\nReworked: ${redelivery.text}${reintegration ? `\n\nIntegration:\n${reintegration.text}` : ''}`);
      } catch (error) {
        report('delivery failed', { feature, error: String(error) });
        return outcome(`The factory failed, not the code: ${error}`, true);
      }
    },
  });
  const integrate = defineTool({
    name: 'integrate_features',
    description: 'Merge delivered features into the integration branch one at a time, in the order given. Each merge is '
      + 'built and tested before integration moves; a feature that conflicts or breaks the build is reported and left out. '
      + 'Then the judge checks every integrated feature on the final build. Takes minutes.',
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
        return outcome((await oneIntegrationAtATime(() => factory.integrate(features))).text);
      } catch (error) {
        report('integration failed', { error: String(error) });
        return outcome(`The factory failed, not the code: ${error}`, true);
      }
    },
  });
  return defineExtension({ name: 'orchestrator', tools: [plan, deliver, integrate] });

  async function integrateDelivery(factory: Factory, feature: string, delivery: Delivery): Promise<Integration | undefined> {
    if (!delivery.delivered || !delivery.branch || !delivery.sha) return undefined;
    const delivered = { feature, branch: delivery.branch, sha: delivery.sha };
    return oneIntegrationAtATime(() => factory.integrate([delivered]));
  }
}

// Every side effect is keyed by the run and round, so a replayed delivery resumes instead of duplicating work:
// the coder dedupes on messageId and the launcher keys sandboxes on the SHA.
export class Factory {
  private readonly peers: Peers;
  private readonly runId: string;
  private readonly report: Report;
  private blockingReview?: string;

  constructor(peers: Peers, runId: string, report: Report) {
    this.peers = peers;
    this.runId = runId;
    this.report = report;
  }

  // `scenarioSet` names the judge's scenario directory; it differs from `feature` only when one set checks several branches.
  // A normal delivery gets one round on the normal pool; if that round fails, the fast pool reworks it from the feedback.
  // `rework` sends the coder back to an earlier attempt with feedback, such as a conflict with integration.
  async deliver(feature: string, brief: string, scenarioSet = feature, pace: Pace = 'normal', rework?: Rework): Promise<Delivery> {
    const lastRound = pace === 'fast' ? MAX_ROUNDS : 1;
    const work = { feature, brief, scenarioSet, startFrom: rework?.startFrom };
    const attempt = await this.runRounds(pace, work, 1, lastRound, rework?.feedback ?? '');
    if (attempt.delivered || pace === 'fast' || attempt.feedback === undefined) return attempt;
    this.report('escalated', { feature, round: lastRound, from: attempt.branch });
    const startFrom = attempt.feedback ? attempt.branch : undefined;
    return this.runRounds('fast', { feature, brief, scenarioSet, startFrom }, lastRound + 1, MAX_ROUNDS, attempt.feedback);
  }

  private runRounds(pace: Pace, work: Work, firstRound: number, lastRound: number, feedback: string): Promise<Attempt> {
    return this.peers.coders[pace].use((coderUrl) => this.roundsOn(coderUrl, work, firstRound, lastRound, feedback));
  }

  // `feedback` on a failed attempt means another coder can rework it; a stop for a person or the judge carries none.
  private async roundsOn(coderUrl: string, work: Work, firstRound: number, lastRound: number, feedback: string): Promise<Attempt> {
    const { feature, brief, scenarioSet, startFrom } = work;
    const branch = `agents/${podOf(coderUrl)}/${feature}`;
    let previousSha: string | undefined;
    for (let round = firstRound; round <= lastRound; round++) {
      const handedOver = round === firstRound && startFrom !== branch ? startFrom : undefined;
      const request = coderRequest(feature, brief, feedback, handedOver);
      const reply = await this.askCoder(coderUrl, `${this.runId}-${round}`, request);
      const sha = lastSha(reply);
      this.report('coded', { feature, round, sha, coder: podOf(coderUrl) });
      if (!sha || sha === previousSha) {
        const text = `Not delivered: in round ${round} the coder pushed no new commit. Its reply:\n${reply}`;
        return { delivered: false, rounds: round, text, feedback, branch };
      }
      previousSha = sha;
      const checked = await this.check(scenarioSet, `${branch} at ${sha}`, sha);
      const result = 'passed' in checked ? await this.review(work, sha, checked.passed) : checked;
      if ('outcome' in result) return { delivered: result.outcome.startsWith('Delivered'), rounds: round, text: result.outcome, branch, sha };
      feedback = result.feedback;
    }
    return { delivered: false, rounds: lastRound, text: `Not delivered after ${lastRound} rounds, last at ${branch}. Last feedback:\n${feedback}`, feedback, branch };
  }

  private async check(feature: string, commit: string, sha: string): Promise<Checked> {
    const sandbox = await this.runSandbox(sha);
    this.report('sandbox', { feature, sha, status: sandbox.status, phases: sandbox.phases });
    try {
      if (sandbox.status === 'failed') return { feedback: buildFeedback(sandbox) };
      if (sandbox.status === 'built') return { passed: `Delivered ${commit}: build and tests pass. The app serves nothing, so the judge checked nothing.` };
      if (sandbox.status !== 'ready') throw new Error(`sandbox ${sandbox.id} ended ${sandbox.status}`);
      const verdict = await this.askJudge(feature, sandbox.address);
      this.report('judged', { feature, sha, ...verdict });
      if (verdict.error) return { outcome: `Stopped: the judge could not check ${feature}: ${verdict.error}` };
      if (verdict.verdict === 'pass') return { passed: `Delivered ${commit}: ${verdict.passed} acceptance scenarios pass.` };
      if (verdict.verdict === 'unsure') return { outcome: `Stopped at ${commit} for a person: the judge could not decide on: ${verdict.unsure.join('; ')}.` };
      return { feedback: `The acceptance check found these behaviours missing or wrong:\n${verdict.failed.map((behaviour) => `- ${behaviour}`).join('\n')}` };
    } finally {
      await this.destroy(sandbox);
    }
  }

  // Runs once the behaviour checks pass; blocking findings go back to the coder like a failed scenario.
  // A re-review gets the last blocking findings, so it checks those instead of raising new ones each round.
  private async review(work: Work, sha: string, passed: string): Promise<{ outcome: string } | { feedback: string }> {
    const body = JSON.stringify({ feature: work.feature, brief: work.brief, sha, previous: this.blockingReview });
    const review = await this.call<Review>(this.peers.reviewerUrl, '/reviews', { method: 'POST', body });
    this.report('reviewed', { feature: work.feature, sha, ...review });
    if ('error' in review) return { outcome: `Stopped: the reviewer could not review ${work.feature}: ${review.error}` };
    if (!review.approved) {
      this.blockingReview = review.findings;
      return { feedback: `The code review found problems. Fix every CRITICAL and REQUIRED finding:\n${review.findings}` };
    }
    return { outcome: `${passed}\nCode review approved. Its non-blocking findings:\n${review.findings}` };
  }

  // The launcher keys sandboxes on the SHA, so the promoted candidate's sandbox is the integration head's: reuse it
  // instead of deleting it and asking for the same SHA again, which returns the one being destroyed.
  async integrate(features: Delivered[]): Promise<Integration> {
    const lines: string[] = [];
    const rework: Record<string, string> = {};
    const integrated: string[] = [];
    let head: { sha: string; sandbox?: Sandbox } | undefined;
    for (const delivered of features) {
      const merged = await this.integrateOne(delivered);
      lines.push(`${delivered.feature}: ${merged.text}`);
      if (merged.rework) rework[delivered.feature] = merged.rework;
      if (!merged.integration) continue;
      integrated.push(delivered.feature);
      if (merged.integration === head?.sha) continue;
      if (head?.sandbox) await this.destroy(head.sandbox);
      head = { sha: merged.integration, sandbox: merged.sandbox };
    }
    if (!head || integrated.length === 0) return { text: lines.join('\n'), rework };
    const judged = await this.judgeIntegration(integrated, head.sha, head.sandbox);
    return { text: [...lines, ...judged].join('\n'), rework };
  }

  private async integrateOne(delivered: Delivered): Promise<{ text: string; integration?: string; sandbox?: Sandbox; rework?: string }> {
    const merge = await this.call<Merge>(this.peers.integratorUrl, '/merges', { method: 'POST', body: JSON.stringify(delivered) });
    this.report('merge', { ...delivered, ...merge });
    if (merge.status === 'already integrated') return { text: 'already on integration.', integration: merge.integration };
    if (merge.status === 'conflict') {
      const files = merge.files.join(', ');
      const rework = `Your branch conflicts with integration in ${files}: other features changed them since you started. Call \`git_merge\` with integration, resolve every conflict so both sides keep working, and commit.`;
      return { text: `conflicts with integration in ${files}.`, rework };
    }
    if (merge.status !== 'merged') return { text: `the integrator refused it: ${merge.error}` };
    const sandbox = await this.runSandbox(merge.candidate);
    this.report('sandbox', { feature: delivered.feature, sha: merge.candidate, status: sandbox.status, phases: sandbox.phases });
    let promoted = false;
    try {
      if (sandbox.status === 'failed') {
        const feedback = buildFeedback(sandbox);
        return { text: `merged with integration, it breaks the build:\n${feedback}`, rework: `Merged with integration, your branch breaks the build. Call \`git_merge\` with integration and fix it.\n${feedback}` };
      }
      if (sandbox.status !== 'ready' && sandbox.status !== 'built') throw new Error(`sandbox ${sandbox.id} ended ${sandbox.status}`);
      const promotion = await this.call<{ integration?: string; error?: string }>(this.peers.integratorUrl, '/promotions', { method: 'POST', body: JSON.stringify({ candidate: merge.candidate }) });
      this.report('promotion', { feature: delivered.feature, candidate: merge.candidate, ...promotion });
      if (!promotion.integration) return { text: `integration did not move: ${promotion.error}` };
      promoted = true;
      return { text: `integrated at ${promotion.integration}.`, integration: promotion.integration, sandbox };
    } finally {
      if (!promoted) await this.destroy(sandbox);
    }
  }

  // A judged app keeps the state its scenarios created, so a sandbox is judged once and then destroyed.
  private async judgeIntegration(features: string[], head: string, kept?: Sandbox): Promise<string[]> {
    const sandbox = kept ?? await this.runSandbox(head);
    this.report('sandbox', { feature: INTEGRATION, sha: head, status: sandbox.status, phases: sandbox.phases });
    try {
      if (sandbox.status === 'failed') return [`Integration at ${head} fails its build: ${buildFeedback(sandbox)}`];
      if (sandbox.status === 'built') return [`Integration at ${head} builds and passes its tests; the app serves nothing, so the judge checked nothing.`];
      if (sandbox.status !== 'ready') throw new Error(`sandbox ${sandbox.id} ended ${sandbox.status}`);
      const lines = [`Integration at ${head}, judged:`];
      for (const feature of features) {
        const verdict = await this.askJudge(feature, sandbox.address);
        this.report('judged', { feature, sha: head, ...verdict });
        lines.push(`- ${feature}: ${verdict.error ? `judge error: ${verdict.error}` : `${verdict.verdict}, ${verdict.passed} passed${verdict.failed.length ? `; failing: ${verdict.failed.join('; ')}` : ''}`}`);
      }
      return lines;
    } finally {
      await this.destroy(sandbox);
    }
  }

  // A SHA's sandbox may still be shutting down from an earlier check of the same SHA; ask again once it is gone.
  private async runSandbox(sha: string): Promise<Sandbox> {
    const body = JSON.stringify({ sha, observer: this.peers.observer });
    const deadline = Date.now() + SANDBOX_DEADLINE_MS;
    let sandbox = await this.call<Sandbox>(this.peers.launcherUrl, '/sandboxes', { method: 'POST', body });
    while (sandbox.status === 'destroying' || PENDING_STATUSES.has(sandbox.status)) {
      if (!sandbox.id) throw new Error(`launcher refused the sandbox: ${sandbox.error}`);
      if (Date.now() > deadline) throw new Error(`sandbox ${sandbox.id} still ${sandbox.status} after ${SANDBOX_DEADLINE_MS} ms`);
      await sleep(SANDBOX_POLL_MS);
      sandbox = sandbox.status === 'destroying'
        ? await this.call<Sandbox>(this.peers.launcherUrl, '/sandboxes', { method: 'POST', body })
        : await this.call<Sandbox>(this.peers.launcherUrl, `/sandboxes/${sandbox.id}`);
    }
    if (!sandbox.id) throw new Error(`launcher refused the sandbox: ${sandbox.error}`);
    return sandbox;
  }

  private askCoder(coderUrl: string, messageId: string, text: string): Promise<string> {
    return askAgent(coderUrl, messageId, text);
  }

  private async destroy(sandbox: Sandbox): Promise<void> {
    await this.call(this.peers.launcherUrl, `/sandboxes/${sandbox.id}`, { method: 'DELETE' });
  }

  private askJudge(feature: string, address: string): Promise<Verdict> {
    return this.call<Verdict>(this.peers.judgeUrl, '/verdicts', { method: 'POST', body: JSON.stringify({ feature, address }) });
  }

  private async call<T = unknown>(base: string, path: string, init: RequestInit = {}): Promise<T> {
    const response = await fetch(base + path, { ...init, headers: { 'Content-Type': 'application/json' } });
    return (await response.json()) as T;
  }
}

// A coder pod has one working copy, so it works on one delivery at a time; parallel deliveries need several pods.
export class CoderPool {
  private readonly idle: string[];
  private readonly waiting: ((url: string) => void)[] = [];

  constructor(urls: string[]) {
    this.idle = [...urls];
  }

  async use<T>(work: (coderUrl: string) => Promise<T>): Promise<T> {
    const url = this.idle.shift() ?? await new Promise<string>((resolve) => this.waiting.push(resolve));
    try {
      return await work(url);
    } finally {
      const next = this.waiting.shift();
      if (next) next(url);
      else this.idle.push(url);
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

export function buildFeedback(sandbox: Sandbox): string {
  const failedPhase = Object.entries(sandbox.phases).find(([, state]) => state === 'failed')?.[0] ?? 'unknown';
  if (failedPhase === 'run') return 'The build and tests passed, but the app exited with an error when started.';
  return `The ${failedPhase} phase failed. The end of its log:\n\n${sandbox.buildLog ?? '(no log)'}`;
}

export function lastSha(reply: string): string | undefined {
  return reply.match(FULL_SHA)?.at(-1);
}

function serializer() {
  let queue: Promise<unknown> = Promise.resolve();
  return <T>(work: () => Promise<T>): Promise<T> => {
    const run = queue.then(work);
    queue = run.catch(() => undefined);
    return run;
  };
}

function podOf(url: string): string {
  return new URL(url).hostname.split('.')[0];
}

function outcome(text: string, isError = false): ToolExecutionResult {
  return { output: [{ type: 'text', text }], isError };
}
