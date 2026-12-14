import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { setTimeout as sleep } from 'node:timers/promises';
import { after, afterEach, test } from 'node:test';
import { CoderPool, codersOf } from '../coder-pool.ts';
import { orchestratorExtension } from '../orchestrator.ts';
import { waitingPlans, waitingSkeletons } from '../publish-brief.ts';
import type { SkeletonFile } from '../skeleton.ts';

// The integrator: it accepts every skeleton.
const integrator = createServer((_request, response) => response.writeHead(200, { 'Content-Type': 'application/json' }).end('{"written":[],"unchanged":[]}'));
await new Promise<void>((resolve) => integrator.listen(0, '127.0.0.1', resolve));
after(() => {
  integrator.closeAllConnections();
  integrator.close();
});
const repo = join(mkdtempSync(join(tmpdir(), 'runs-')), 'code.git');
execFileSync('git', ['init', '--bare', repo]);

// Each setup() gets its own data directory, removed after the test.
const dataDirs: string[] = [];
afterEach(() => {
  for (const dir of dataDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

// The planner answers with `plans[taskId prefix]`; a coder call is recorded. The empty repository makes every
// delivery end at once with "no new commit", so only the request the coder received matters.
function setup(plans: Record<string, string | Error>, skeletons: Record<string, SkeletonFile[]> = {}) {
  const requests: string[] = [];
  const ask = async (url: string, id: string, text: string) => {
    if (url === 'planner') {
      const run = id.replace(/-plan(-whole)?$/, '');
      // The planner publishes its skeleton files while its reply is still pending.
      await sleep(5);
      if (skeletons[run]) waitingSkeletons.get(run)?.(skeletons[run]);
      const plan = plans[run];
      if (plan instanceof Error) throw plan;
      return plan;
    }
    requests.push(text);
    return 'Pushed.';
  };
  const peers = { coders: new CoderPool(codersOf(['coder'])), plannerUrl: 'planner', reviewerUrl: '', integratorUrl: `http://127.0.0.1:${(integrator.address() as AddressInfo).port}`, judgeUrl: '', launcherUrl: '', codeRepo: repo, observer: '', reviewMerge: 'advisory' as const };
  const dataDir = mkdtempSync(join(tmpdir(), 'runs-data-'));
  dataDirs.push(dataDir);
  const extension = orchestratorExtension(peers, () => {}, 1_000, ask, dataDir) as unknown as { tools: { name: string; execute: (args: object, api: object, context?: object) => Promise<{ output: { text: string }[]; isError: boolean }> }[] };
  const tool = (name: string) => extension.tools.find((candidate) => candidate.name === name)!;
  const call = (name: string, run: string, args: object) => tool(name).execute(args, { conversationId: run, taskId: `${run}`, entries: async () => ({ items: [{ kind: 'input', model: [{ role: 'user', content: 's' }] }] }) }, {});
  // Plans through `deliver_plan`, which also delivers the plan's features; their requests are kept per run.
  // deliver_feature refuses a feature that was not a factory failure, so the plan's own delivery is what is read.
  const sent = new Map<string, string[]>();
  const plan = async (run: string) => {
    requests.length = 0;
    const result = await call('deliver_plan', run, { specification: 's' });
    sent.set(run, requests.splice(0));
    return result;
  };
  // The first request the coder received while deliver_plan delivered the run's plan.
  const firstRequest = async (run: string, _feature: string) => sent.get(run)![0];
  return { requests, call, plan, firstRequest, sent, tools: extension.tools.map((candidate) => candidate.name) };
}

test('the orchestrator has no plan_features tool', () => {
  assert.ok(!setup({}).tools.includes('plan_features'));
});

test('two runs that plan the same feature each deliver their own brief, interleaved', async () => {
  const { plan, firstRequest } = setup({ A: '## alpha\nBrief of A', B: '## alpha\nBrief of B' });
  await plan('A');
  await plan('B');
  assert.match(await firstRequest('A', 'alpha'), /Brief of A/);
  assert.match(await firstRequest('B', 'alpha'), /Brief of B/);
});

test('a run that plans after another run finished delivers its own brief', async () => {
  const { plan, firstRequest } = setup({ A: '## alpha\nBrief of A', B: '## alpha\nBrief of B' });
  await plan('A');
  assert.match(await firstRequest('A', 'alpha'), /Brief of A/);
  await plan('B');
  assert.match(await firstRequest('B', 'alpha'), /Brief of B/);
});

test('a run names its own skeleton paths in place of the marker line, without file contents', async () => {
  const { firstRequest, plan } = setup({
    A: '## alpha\nObjective.\n- Shared skeleton: yes',
    B: '## alpha\nObjective.\n- Shared skeleton: yes',
  }, {
    A: [{ path: 'server.js', content: 'SECRET-CONTENT' }, { path: 'package.json', content: '{}' }],
    B: [{ path: 'other.js', content: 'x' }],
  });
  await plan('A');
  await plan('B');
  const request = await firstRequest('A', 'alpha');
  assert.ok(request.includes('Objective.\nThe shared files server.js, package.json exist on integration; never edit them.'));
  assert.ok(!request.includes('other.js'));
  assert.ok(!request.includes('SECRET-CONTENT'));
  assert.ok(!request.includes('Shared skeleton: yes'));
});

test('a feature only another run planned is unknown: an error and no delivery', async () => {
  const { requests, call, plan } = setup({ A: '## alpha\nBrief of A', B: '## beta\nBrief of B' });
  await plan('A');
  await plan('B');
  const result = await call('deliver_feature', 'B', { feature: 'alpha' });
  assert.equal(result.isError, true);
  assert.deepEqual(requests, []);
});

test('a marked brief in a plan without a skeleton is refused and nothing is delivered', async () => {
  const { requests, call, plan } = setup({ A: '## alpha\nShared skeleton: yes' });
  await plan('A');
  const result = await call('deliver_feature', 'A', { feature: 'alpha' });
  assert.equal(result.isError, true);
  assert.deepEqual(requests, []);
});

test('a planner failure leaves the run with no plan, so nothing is delivered', async () => {
  const { requests, call, plan } = setup({ A: new Error('planner down') });
  const failed = await plan('A');
  assert.equal(failed.isError, true);
  const result = await call('deliver_feature', 'A', { feature: 'alpha' });
  assert.equal(result.isError, true);
  assert.deepEqual(requests, []);
});

// A standalone write_brief call ends its turn with no model text, so the real planner's A2A reply is always empty;
// its brief reaches the orchestrator only through the HTTP publish that `brief:` races against that reply.
test('a feature brief that arrives only by HTTP publish, its A2A reply staying empty, still reaches the coder', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'runs-data-'));
  dataDirs.push(dataDir);
  const requests: string[] = [];
  const ask = async (url: string, id: string, text: string) => {
    if (url !== 'planner') {
      requests.push(text);
      return 'Pushed.';
    }
    if (id.endsWith('-plan')) {
      await sleep(5);
      waitingPlans.get(id.replace(/-plan$/, ''))?.('Outline', '- alpha — Depends on: none');
      return '';
    }
    const briefId = /Brief id: (\S+)/.exec(text)?.[1];
    waitingPlans.get(briefId ?? '')?.('alpha', '## alpha\nBrief of alpha');
    return '';
  };
  const peers = { coders: new CoderPool(codersOf(['coder'])), plannerUrl: 'planner', reviewerUrl: '', integratorUrl: `http://127.0.0.1:${(integrator.address() as AddressInfo).port}`, judgeUrl: '', launcherUrl: '', codeRepo: repo, observer: '', reviewMerge: 'advisory' as const };
  const extension = orchestratorExtension(peers, () => {}, 1_000, ask, dataDir) as unknown as { tools: { name: string; execute: (args: object, api: object, context?: object) => Promise<{ output: { text: string }[]; isError: boolean }> }[] };
  const api = { conversationId: 'R', taskId: 'R', entries: async () => ({ items: [{ kind: 'input', model: [{ role: 'user', content: 's' }] }] }) };
  await extension.tools.find((candidate) => candidate.name === 'deliver_plan')!.execute({ specification: 's' }, api, {});
  assert.match(requests[0], /Brief of alpha/);
});
