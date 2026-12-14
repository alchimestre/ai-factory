import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readdirSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { CoderPool, codersOf } from '../coder-pool.ts';
import { orchestratorExtension } from '../orchestrator.ts';

const REFUSED = 'deliver_plan already ran in this run; call deliver_feature for a feature whose outcome says the factory failed';
const root = mkdtempSync(join(tmpdir(), 'workflow-'));
const repo = join(root, 'code.git');
const work = join(root, 'work');
execFileSync('git', ['init', '--bare', repo]);
execFileSync('git', ['init', work]);

type Merge = { feature: string; branch: string; sha: string };
const merges: Merge[] = [];
let promotions = 0;
const factory = createServer((request, response) => {
  let body = '';
  request.on('data', (chunk) => (body += chunk));
  request.on('end', () => {
    response.setHeader('Content-Type', 'application/json');
    if (request.url === '/sandboxes') response.end(JSON.stringify({ id: 's', status: 'built', phases: {}, address: '', expiresAt: Date.now() + 60_000 }));
    else if (request.url === '/merges') {
      merges.push(JSON.parse(body));
      response.end(JSON.stringify({ status: 'merged', candidate: 'c', sameTree: true }));
    } else if (request.url === '/promotions') response.end(JSON.stringify({ integration: `integration-${++promotions}` }));
    else response.end('{}');
  });
});
await new Promise<void>((resolve) => factory.listen(0, '127.0.0.1', resolve));
const url = `http://127.0.0.1:${(factory.address() as AddressInfo).port}`;
after(() => factory.close());

const tip = (feature: string) => execFileSync('git', ['ls-remote', '--heads', repo, `refs/heads/agents/coder-0/${feature}`]).toString().split('\t')[0];

type Result = { output: { text: string }[]; isError: boolean; control?: { terminate: boolean } };

// The planner answers `plan`. A coder pushes a commit on its feature's branch, except for the features in `idle`
// (no commit: not delivered) and the features in `broken`, whose first call throws (a factory failure).
function setup(plan: string, options: { idle?: string[]; broken?: string[] } = {}) {
  const broken = new Set(options.broken);
  const ask = async (target: string, _id: string, text: string) => {
    if (target === 'planner') return plan;
    const feature = /^Feature: (\S+)/.exec(text)![1];
    if (broken.delete(feature)) throw new Error('coder unreachable');
    if (!options.idle?.includes(feature)) {
      execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '--allow-empty', '-m', `${feature} ${Math.random()}`], { cwd: work });
      execFileSync('git', ['push', '--force', repo, `HEAD:refs/heads/agents/coder-0/${feature}`], { cwd: work });
    }
    return 'Pushed.';
  };
  const peers = { coders: new CoderPool(codersOf(['coder'])), plannerUrl: 'planner', reviewerUrl: '', integratorUrl: url, judgeUrl: url, launcherUrl: url, codeRepo: repo, observer: '', reviewMerge: 'advisory' as const };
  const dataDir = mkdtempSync(join(tmpdir(), 'workflow-data-'));
  const extension = orchestratorExtension(peers, () => {}, 1_000, ask, dataDir) as unknown as { tools: { name: string; execute: (args: object, api: object, context?: object) => Promise<Result> }[] };
  const call = (name: string, args: object = {}, run = 'run') => extension.tools.find((tool) => tool.name === name)!.execute(args, { conversationId: run, taskId: run }, {});
  return { call, dataDir };
}

test('a second deliver_plan is refused with the exact text and deletes nothing', async () => {
  const { call, dataDir } = setup('## alpha\nBrief of alpha');
  await call('deliver_plan', { specification: 's' });
  const second = await call('deliver_plan', { specification: 's' });
  assert.equal(second.isError, true);
  assert.equal(second.output[0].text, REFUSED);
  assert.equal(readdirSync(join(dataDir, 'plans')).length, 1);
});

test('deliver_feature refuses a delivered, a blocked and a code-failed feature, naming the feature and its outcome', async () => {
  const { call } = setup('## alpha\nBrief of alpha\n\n## beta\nBrief of beta\nDepends on: gamma\n\n## gamma\nBrief of gamma', { idle: ['gamma'] });
  await call('deliver_plan', { specification: 's' });
  const delivered = await call('deliver_feature', { feature: 'alpha' });
  assert.equal(delivered.isError, true);
  assert.match(delivered.output[0].text, /alpha/);
  assert.match(delivered.output[0].text, /Delivered agents\/coder-0\/alpha at /);
  const blocked = await call('deliver_feature', { feature: 'beta' });
  assert.equal(blocked.isError, true);
  assert.match(blocked.output[0].text, /beta/);
  assert.match(blocked.output[0].text, /Not started: blocked by gamma/);
  const failed = await call('deliver_feature', { feature: 'gamma' });
  assert.equal(failed.isError, true);
  assert.match(failed.output[0].text, /gamma/);
  assert.match(failed.output[0].text, /the coder pushed no new commit/);
});

// No control.terminate here even on success: ending the orchestrator's own turn atomically on the tool call would
// leave its A2A answer empty (the same defect write_brief had), since only the model's own text becomes a task's
// answer. Letting the round continue gives the model a real turn to write the closing report as plain text.
test('deliver_plan does not force control.terminate, so the orchestrator still gets a turn to write its report', async () => {
  const { call } = setup('## alpha\nBrief of alpha\n\n## beta\nBrief of beta\nDepends on: gamma\n\n## gamma\nBrief of gamma', { idle: ['gamma'] });
  const result = await call('deliver_plan', { specification: 's' });
  assert.equal(result.control, undefined);
  const report = result.output[0].text.split('Report:\n')[1].split('\n');
  assert.deepEqual(report.sort(), ['alpha: delivered; on integration: yes', 'beta: blocked; on integration: no', 'gamma: not delivered; on integration: no']);
});

test('deliver_plan with a factory failure does not end the run, and deliver_feature accepts that feature', async () => {
  const { call } = setup('## alpha\nBrief of alpha', { broken: ['alpha'] });
  const result = await call('deliver_plan', { specification: 's' });
  assert.equal(result.control, undefined);
  assert.match(result.output[0].text, /Report:\nalpha: not delivered; on integration: no/);
  const retry = await call('deliver_feature', { feature: 'alpha' });
  assert.equal(retry.isError, false);
  assert.match(retry.output[0].text, /^Delivered /);
});

test('integrate_features refuses when deliver_feature delivered nothing', async () => {
  const { call } = setup('## alpha\nBrief of alpha');
  await call('deliver_plan', { specification: 's' });
  const before = merges.length;
  const result = await call('integrate_features');
  assert.equal(result.isError, true);
  assert.equal(result.control, undefined);
  assert.equal(merges.length, before);
});

test('integrate_features merges the stored branches and SHAs in delivery order', async () => {
  const { call } = setup('## alpha\nBrief of alpha\n\n## beta\nBrief of beta', { broken: ['alpha'] });
  await call('deliver_plan', { specification: 's' });
  await call('deliver_feature', { feature: 'alpha' });
  const before = merges.length;
  const result = await call('integrate_features');
  assert.equal(result.isError, false);
  assert.equal(result.control, undefined);
  const final = merges.slice(before);
  assert.deepEqual(final.map((merge) => merge.feature), ['beta', 'alpha']);
  assert.deepEqual(final.map((merge) => merge.branch), ['agents/coder-0/beta', 'agents/coder-0/alpha']);
  assert.deepEqual(final.map((merge) => merge.sha), [tip('beta'), tip('alpha')]);
});
