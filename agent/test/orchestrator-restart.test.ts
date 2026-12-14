import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { CoderPool, codersOf } from '../coder-pool.ts';
import { orchestratorExtension } from '../orchestrator.ts';

const SKELETON = '`server.js`:\n```js\nconst a = 1;\n```';
const PLAN = `## alpha\nObjective.\n- Shared skeleton: yes\n\n## beta\nBrief of beta\n\n## Shared skeleton\n${SKELETON}`;
const repo = join(await mkdtemp(join(tmpdir(), 'restart-repo-')), 'code.git');
execFileSync('git', ['init', '--bare', repo]);

type Tool = { name: string; execute: (args: object, api: object, context?: object) => Promise<{ output: { text: string }[]; isError: boolean }> };

// A process: an extension instance on `dir`. The planner answers with `plans.shift()`; coder requests are recorded.
function instance(dir: string, plans: (string | Error)[] = []) {
  const requests: string[] = [];
  const ask = async (url: string, _id: string, text: string) => {
    if (url === 'planner') {
      const plan = plans.shift()!;
      if (plan instanceof Error) throw plan;
      return plan;
    }
    requests.push(text);
    return 'Pushed.';
  };
  const peers = { coders: new CoderPool(codersOf(['coder'])), plannerUrl: 'planner', reviewerUrl: '', integratorUrl: '', judgeUrl: '', launcherUrl: '', codeRepo: repo, observer: '', reviewMerge: 'advisory' as const };
  const extension = orchestratorExtension(peers, () => {}, 1_000, ask, dir) as unknown as { tools: Tool[] };
  const call = (name: string, run: string, args: object) => extension.tools.find((tool) => tool.name === name)!.execute(args, { conversationId: run, taskId: run, entries: async () => ({ items: [{ kind: 'input', model: [{ role: 'user', content: 's' }] }] }) }, {});
  return { requests, call };
}

test('a restarted instance delivers the stored brief with the skeleton inserted', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'restart-'));
  await instance(dir, [PLAN]).call('deliver_plan', 'run', { specification: 's' });
  const restarted = instance(dir);
  await restarted.call('deliver_feature', 'run', { feature: 'alpha' });
  assert.equal(restarted.requests.length, 1);
  assert.ok(restarted.requests[0].includes(`Objective.\n${SKELETON}`));
});

test('a fresh instance without a plan file refuses delivery', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'restart-'));
  const fresh = instance(dir);
  const result = await fresh.call('deliver_feature', 'run', { feature: 'alpha' });
  assert.equal(result.isError, true);
  assert.match(result.output[0].text, /none \(no plan was stored; call deliver_plan first\)/);
  assert.deepEqual(fresh.requests, []);
});

test('a failed re-planning removes the old plan file, so a restart refuses delivery', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'restart-'));
  const first = instance(dir, [PLAN, new Error('down')]);
  await first.call('deliver_plan', 'run', { specification: 's' });
  await first.call('deliver_plan', 'run', { specification: 's' });
  const restarted = instance(dir);
  const result = await restarted.call('deliver_feature', 'run', { feature: 'beta' });
  assert.equal(result.isError, true);
  assert.deepEqual(restarted.requests, []);
});

test('runs are stored apart, and an id with path characters stays inside the plans directory', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'restart-'));
  const planner = instance(dir, ['## alpha\nBrief one', '## alpha\nBrief two']);
  await planner.call('deliver_plan', '../../x/..', { specification: 's' });
  await planner.call('deliver_plan', 'a/b', { specification: 's' });
  assert.deepEqual(await readdir(dir), ['plans']);
  assert.equal((await readdir(join(dir, 'plans'))).length, 2);
  const restarted = instance(dir);
  await restarted.call('deliver_feature', '../../x/..', { feature: 'alpha' });
  await restarted.call('deliver_feature', 'a/b', { feature: 'alpha' });
  assert.match(restarted.requests[0], /Brief one/);
  assert.match(restarted.requests[1], /Brief two/);
});
