import { setTimeout as sleep } from 'node:timers/promises';
import { defineExtension, defineTool, type ToolExecutionResult } from '@earendil-works/pi-durable';
import { obj, oneOf, opt, str } from '@earendil-works/pi-schema';
import { connectAgent, isTask, sendText, textOf, waitForTask } from '@leocavalcante/pi-a2a/client';
import { FEATURE_PATTERN } from './coder.ts';

const MAX_ROUNDS = 3;
const SANDBOX_POLL_MS = 5_000;
const SANDBOX_DEADLINE_MS = 2_400_000;
const PENDING_STATUSES = new Set(['fetching', 'building', 'starting']);
const FULL_SHA = /\b[0-9a-f]{40}\b/g;

export type Pace = 'normal' | 'fast';
export type Peers = { coders: Record<Pace, CoderPool>; judgeUrl: string; launcherUrl: string; observer: string };
type Sandbox = { id: string; status: string; phases: Record<string, string>; buildLog?: string; address: string; error?: string };
type Verdict = { verdict: 'pass' | 'fail' | 'unsure'; passed: number; failed: string[]; unsure: string[]; error?: string };
type Report = (event: string, fields: object) => void;
export type Delivery = { delivered: boolean; rounds: number; text: string };

export function orchestratorExtension(peers: Peers, report: Report) {
  const deliver = defineTool({
    name: 'deliver_feature',
    description: `Deliver one feature: the coder implements the brief, the sandbox builds and tests it, the judge checks it, `
      + `and failures go back to the coder, up to ${MAX_ROUNDS} rounds. Returns the outcome. Takes minutes.`,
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
        return outcome(delivery.text);
      } catch (error) {
        report('delivery failed', { feature, error: String(error) });
        return outcome(`The factory failed, not the code: ${error}`, true);
      }
    },
  });
  return defineExtension({ name: 'orchestrator', tools: [deliver] });
}

// Every side effect is keyed by the run and round, so a replayed delivery resumes instead of duplicating work:
// the coder dedupes on messageId and the launcher keys sandboxes on the SHA.
export class Factory {
  private readonly peers: Peers;
  private readonly runId: string;
  private readonly report: Report;

  constructor(peers: Peers, runId: string, report: Report) {
    this.peers = peers;
    this.runId = runId;
    this.report = report;
  }

  // `scenarioSet` names the judge's scenario directory; it differs from `feature` only when one set checks several branches.
  deliver(feature: string, brief: string, scenarioSet = feature, pace: Pace = 'normal'): Promise<Delivery> {
    return this.peers.coders[pace].use((coderUrl) => this.deliverWith(coderUrl, feature, brief, scenarioSet));
  }

  private async deliverWith(coderUrl: string, feature: string, brief: string, scenarioSet: string): Promise<Delivery> {
    const branch = `agents/${podOf(coderUrl)}/${feature}`;
    let feedback = '';
    let previousSha: string | undefined;
    for (let round = 1; round <= MAX_ROUNDS; round++) {
      const reply = await this.askCoder(coderUrl, `${this.runId}-${round}`, coderRequest(feature, brief, feedback));
      const sha = lastSha(reply);
      this.report('coded', { feature, round, sha });
      if (!sha || sha === previousSha) {
        return { delivered: false, rounds: round, text: `Not delivered: in round ${round} the coder pushed no new commit. Its reply:\n${reply}` };
      }
      previousSha = sha;
      const checked = await this.check(scenarioSet, `${branch} at ${sha}`, sha);
      if ('outcome' in checked) return { delivered: checked.outcome.startsWith('Delivered'), rounds: round, text: checked.outcome };
      feedback = checked.feedback;
    }
    return { delivered: false, rounds: MAX_ROUNDS, text: `Not delivered after ${MAX_ROUNDS} rounds, last at ${branch}. Last feedback:\n${feedback}` };
  }

  private async check(feature: string, commit: string, sha: string): Promise<{ outcome: string } | { feedback: string }> {
    const sandbox = await this.runSandbox(sha);
    this.report('sandbox', { feature, sha, status: sandbox.status, phases: sandbox.phases });
    try {
      if (sandbox.status === 'failed') return { feedback: buildFeedback(sandbox) };
      if (sandbox.status === 'built') return { outcome: `Delivered ${commit}: build and tests pass. The app serves nothing, so the judge checked nothing.` };
      if (sandbox.status !== 'ready') throw new Error(`sandbox ${sandbox.id} ended ${sandbox.status}`);
      const verdict = await this.askJudge(feature, sandbox.address);
      this.report('judged', { feature, sha, ...verdict });
      if (verdict.error) return { outcome: `Stopped: the judge could not check ${feature}: ${verdict.error}` };
      if (verdict.verdict === 'pass') return { outcome: `Delivered ${commit}: ${verdict.passed} acceptance scenarios pass.` };
      if (verdict.verdict === 'unsure') return { outcome: `Stopped at ${commit} for a person: the judge could not decide on: ${verdict.unsure.join('; ')}.` };
      return { feedback: `The acceptance check found these behaviours missing or wrong:\n${verdict.failed.map((behaviour) => `- ${behaviour}`).join('\n')}` };
    } finally {
      await this.call(this.peers.launcherUrl, `/sandboxes/${sandbox.id}`, { method: 'DELETE' });
    }
  }

  private async askCoder(coderUrl: string, messageId: string, text: string): Promise<string> {
    const client = await connectAgent(coderUrl);
    const response = await sendText(client, text, { messageId });
    const result = isTask(response) ? await waitForTask(client, response.id) : response;
    return textOf(result);
  }

  private async runSandbox(sha: string): Promise<Sandbox> {
    const body = JSON.stringify({ sha, observer: this.peers.observer });
    let sandbox = await this.call<Sandbox>(this.peers.launcherUrl, '/sandboxes', { method: 'POST', body });
    if (!sandbox.id) throw new Error(`launcher refused the sandbox: ${sandbox.error}`);
    const deadline = Date.now() + SANDBOX_DEADLINE_MS;
    while (PENDING_STATUSES.has(sandbox.status)) {
      if (Date.now() > deadline) throw new Error(`sandbox ${sandbox.id} still ${sandbox.status} after ${SANDBOX_DEADLINE_MS} ms`);
      await sleep(SANDBOX_POLL_MS);
      sandbox = await this.call<Sandbox>(this.peers.launcherUrl, `/sandboxes/${sandbox.id}`);
    }
    return sandbox;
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

export function coderRequest(feature: string, brief: string, feedback: string): string {
  const request = `Feature: ${feature}\n\n${brief}`;
  if (!feedback) return request;
  return `${request}\n\n## Rework\n\nThe branch already holds your last attempt. The factory checked it:\n\n${feedback}`;
}

export function buildFeedback(sandbox: Sandbox): string {
  const failedPhase = Object.entries(sandbox.phases).find(([, state]) => state === 'failed')?.[0] ?? 'unknown';
  if (failedPhase === 'run') return 'The build and tests passed, but the app exited with an error when started.';
  return `The ${failedPhase} phase failed. The end of its log:\n\n${sandbox.buildLog ?? '(no log)'}`;
}

export function lastSha(reply: string): string | undefined {
  return reply.match(FULL_SHA)?.at(-1);
}

function podOf(url: string): string {
  return new URL(url).hostname.split('.')[0];
}

function outcome(text: string, isError = false): ToolExecutionResult {
  return { output: [{ type: 'text', text }], isError };
}
