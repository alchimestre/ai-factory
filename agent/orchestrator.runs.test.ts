import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { CoderPool, codersOf, orchestratorExtension } from './orchestrator.ts';

const SKELETON = '`server.js`:\n```js\nconst a = 1;\n```';
const repo = join(mkdtempSync(join(tmpdir(), 'runs-')), 'code.git');
execFileSync('git', ['init', '--bare', repo]);

// The planner answers with `plans[taskId prefix]`; a coder call is recorded. The empty repository makes every
// delivery end at once with "no new commit", so only the request the coder received matters.
function setup(plans: Record<string, string | Error>) {
  const requests: string[] = [];
  const ask = async (url: string, id: string, text: string) => {
    if (url === 'planner') {
      const plan = plans[id.replace(/-plan$/, '')];
      if (plan instanceof Error) throw plan;
      return plan;
    }
    requests.push(text);
    return 'Pushed.';
  };
  const peers = { coders: new CoderPool(codersOf(['coder'])), plannerUrl: 'planner', reviewerUrl: '', integratorUrl: '', judgeUrl: '', launcherUrl: '', codeRepo: repo, observer: '' };
  const extension = orchestratorExtension(peers, () => {}, 1_000, ask) as unknown as { tools: { name: string; execute: (args: object, api: object, context?: object) => Promise<{ output: { text: string }[]; isError: boolean }> }[] };
  const tool = (name: string) => extension.tools.find((candidate) => candidate.name === name)!;
  const call = (name: string, run: string, args: object) => tool(name).execute(args, { conversationId: run, taskId: `${run}` }, {});
  return { requests, call };
}

test('two runs that plan the same feature each deliver their own brief, interleaved', async () => {
  const { requests, call } = setup({ A: '## alpha\nBrief of A', B: '## alpha\nBrief of B' });
  await call('plan_features', 'A', { specification: 's' });
  await call('plan_features', 'B', { specification: 's' });
  await call('deliver_feature', 'A', { feature: 'alpha' });
  await call('deliver_feature', 'B', { feature: 'alpha' });
  assert.equal(requests.length, 2);
  assert.match(requests[0], /Brief of A/);
  assert.match(requests[1], /Brief of B/);
});

test('a run that plans after another run finished delivers its own brief', async () => {
  const { requests, call } = setup({ A: '## alpha\nBrief of A', B: '## alpha\nBrief of B' });
  await call('plan_features', 'A', { specification: 's' });
  await call('deliver_feature', 'A', { feature: 'alpha' });
  await call('plan_features', 'B', { specification: 's' });
  await call('deliver_feature', 'B', { feature: 'alpha' });
  assert.match(requests[0], /Brief of A/);
  assert.match(requests[1], /Brief of B/);
});

test('a run inserts its own skeleton in place of the marker line', async () => {
  const { requests, call } = setup({
    A: `## alpha\nObjective.\n- Shared skeleton: yes\n\n## Shared skeleton\n${SKELETON}`,
    B: '## alpha\nObjective.\n- Shared skeleton: yes\n\n## Shared skeleton\nOther skeleton',
  });
  await call('plan_features', 'A', { specification: 's' });
  await call('plan_features', 'B', { specification: 's' });
  await call('deliver_feature', 'A', { feature: 'alpha' });
  assert.ok(requests[0].includes(`Objective.\n${SKELETON}`));
  assert.ok(!requests[0].includes('Other skeleton'));
  assert.ok(!requests[0].includes('Shared skeleton: yes'));
});

test('a feature only another run planned is unknown: an error and no delivery', async () => {
  const { requests, call } = setup({ A: '## alpha\nBrief of A', B: '## beta\nBrief of B' });
  await call('plan_features', 'A', { specification: 's' });
  await call('plan_features', 'B', { specification: 's' });
  const result = await call('deliver_feature', 'B', { feature: 'alpha' });
  assert.equal(result.isError, true);
  assert.deepEqual(requests, []);
});

test('a marked brief in a plan without a skeleton is refused and nothing is delivered', async () => {
  const { requests, call } = setup({ A: '## alpha\nShared skeleton: yes' });
  await call('plan_features', 'A', { specification: 's' });
  const result = await call('deliver_feature', 'A', { feature: 'alpha' });
  assert.equal(result.isError, true);
  assert.deepEqual(requests, []);
});

test('a planner failure leaves the run with no plan, so the earlier plan is not delivered', async () => {
  const plans: Record<string, string | Error> = { A: '## alpha\nBrief of A' };
  const { requests, call } = setup(plans);
  await call('plan_features', 'A', { specification: 's' });
  plans.A = new Error('planner down');
  const failed = await call('plan_features', 'A', { specification: 's' });
  assert.equal(failed.isError, true);
  const result = await call('deliver_feature', 'A', { feature: 'alpha' });
  assert.equal(result.isError, true);
  assert.deepEqual(requests, []);
});
