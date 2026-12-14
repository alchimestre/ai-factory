import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, test } from 'node:test';
import { CoderPool, codersOf } from '../coder-pool.ts';
import { orchestratorExtension } from '../orchestrator.ts';

const SKELETON = '`server.js`:\n```js\nconst a = 1;\n```';
const repo = join(mkdtempSync(join(tmpdir(), 'runs-')), 'code.git');
execFileSync('git', ['init', '--bare', repo]);

// Each setup() gets its own data directory, removed after the test.
const dataDirs: string[] = [];
afterEach(() => {
  for (const dir of dataDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

// The planner answers with `plans[taskId prefix]`; a coder call is recorded. The empty repository makes every
// delivery end at once with "no new commit", so only the request the coder received matters.
function setup(plans: Record<string, string | Error>) {
  const requests: string[] = [];
  const ask = async (url: string, id: string, text: string) => {
    if (url === 'planner') {
      const plan = plans[id.replace(/-plan(-whole)?$/, '')];
      if (plan instanceof Error) throw plan;
      return plan;
    }
    requests.push(text);
    return 'Pushed.';
  };
  const peers = { coders: new CoderPool(codersOf(['coder'])), plannerUrl: 'planner', reviewerUrl: '', integratorUrl: '', judgeUrl: '', launcherUrl: '', codeRepo: repo, observer: '', reviewMerge: 'advisory' as const };
  const dataDir = mkdtempSync(join(tmpdir(), 'runs-data-'));
  dataDirs.push(dataDir);
  const extension = orchestratorExtension(peers, () => {}, 1_000, ask, dataDir) as unknown as { tools: { name: string; execute: (args: object, api: object, context?: object) => Promise<{ output: { text: string }[]; isError: boolean }> }[] };
  const tool = (name: string) => extension.tools.find((candidate) => candidate.name === name)!;
  const call = (name: string, run: string, args: object) => tool(name).execute(args, { conversationId: run, taskId: `${run}`, entries: async () => ({ items: [{ kind: 'input', model: [{ role: 'user', content: 's' }] }] }) }, {});
  // Plans through `deliver_plan`, which also delivers once; only the later requests matter.
  const plan = async (run: string) => {
    const result = await call('deliver_plan', run, { specification: 's' });
    requests.length = 0;
    return result;
  };
  // The first request the coder receives while delivering one feature of the run's stored plan.
  const firstRequest = async (run: string, feature: string) => {
    requests.length = 0;
    await call('deliver_feature', run, { feature });
    return requests[0];
  };
  return { requests, call, plan, firstRequest, tools: extension.tools.map((candidate) => candidate.name) };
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

test('a run inserts its own skeleton in place of the marker line', async () => {
  const { requests, call, plan } = setup({
    A: `## alpha\nObjective.\n- Shared skeleton: yes\n\n## Shared skeleton\n${SKELETON}`,
    B: '## alpha\nObjective.\n- Shared skeleton: yes\n\n## Shared skeleton\nOther skeleton',
  });
  await plan('A');
  await plan('B');
  await call('deliver_feature', 'A', { feature: 'alpha' });
  assert.ok(requests[0].includes(`Objective.\n${SKELETON}`));
  assert.ok(!requests[0].includes('Other skeleton'));
  assert.ok(!requests[0].includes('Shared skeleton: yes'));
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

test('a planner failure leaves the run with no plan, so the earlier plan is not delivered', async () => {
  const plans: Record<string, string | Error> = { A: '## alpha\nBrief of A' };
  const { requests, call, plan } = setup(plans);
  await plan('A');
  plans.A = new Error('planner down');
  const failed = await plan('A');
  assert.equal(failed.isError, true);
  const result = await call('deliver_feature', 'A', { feature: 'alpha' });
  assert.equal(result.isError, true);
  assert.deepEqual(requests, []);
});
