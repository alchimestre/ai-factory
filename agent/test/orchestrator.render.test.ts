import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { CoderPool, codersOf } from '../coder-pool.ts';
import { Factory, needsRender, orchestratorExtension } from '../orchestrator.ts';

Object.assign(process.env, { GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' });

const root = mkdtempSync(join(tmpdir(), 'render-'));
const repo = join(root, 'code.git');
const work = join(root, 'work');
execFileSync('git', ['init', '--bare', repo]);
execFileSync('git', ['init', work]);

const sandboxBodies: Record<string, unknown>[] = [];
const judgeBodies: Record<string, unknown>[] = [];
const factory = createServer((request, response) => {
  let body = '';
  request.on('data', (chunk) => (body += chunk));
  request.on('end', () => {
    response.setHeader('Content-Type', 'application/json');
    if (request.url === '/sandboxes' && request.method === 'POST') {
      sandboxBodies.push(JSON.parse(body));
      response.end(JSON.stringify({ id: 's', status: 'ready', phases: {}, address: 'sb-s.sandboxes.svc:8080', renderAddress: 'sb-s.sandboxes.svc:8090', expiresAt: Date.now() + 60_000 }));
    } else if (request.url === '/verdicts') {
      judgeBodies.push(JSON.parse(body));
      response.end(JSON.stringify({ verdict: 'pass', passed: 1, failed: [], unsure: [], answered: 1 }));
    } else if (request.url === '/merges') response.end(JSON.stringify({ status: 'merged', candidate: 'c', sameTree: true }));
    else if (request.url === '/promotions') response.end(JSON.stringify({ integration: 'integration-1' }));
    else response.end('{}');
  });
});
await new Promise<void>((resolve) => factory.listen(0, '127.0.0.1', resolve));
const url = `http://127.0.0.1:${(factory.address() as AddressInfo).port}`;
after(() => factory.close());

for (const [reviews, expected] of [['code, safety', false], ['code, ui', true], ['ux', true]] as const) test(`reviews ${reviews} ${expected ? 'ask' : 'do not ask'} for a renderer`, async () => {
  sandboxBodies.length = 0;
  judgeBodies.length = 0;
  const ask = async (target: string, _id: string, text: string) => {
    if (target === 'planner') return `## alpha\nBrief of alpha\nPages: /, /list\nReviews: ${reviews}`;
    if (!text.startsWith('Feature:')) return '';
    execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '--allow-empty', '-m', 'alpha'], { cwd: work });
    execFileSync('git', ['push', '--force', repo, 'HEAD:refs/heads/agents/coder-0/alpha'], { cwd: work });
    return 'Pushed.';
  };
  const peers = { coders: new CoderPool(codersOf(['coder'])), plannerUrl: 'planner', reviewerUrl: '', integratorUrl: url, judgeUrl: url, launcherUrl: url, codeRepo: repo, observer: '', reviewMerge: 'advisory' as const };
  const extension = orchestratorExtension(peers, () => {}, 1_000, ask, mkdtempSync(join(tmpdir(), 'render-data-'))) as unknown as { tools: { name: string; execute: (args: object, api: object, context?: object) => Promise<unknown> }[] };
  await extension.tools.find((tool) => tool.name === 'deliver_plan')!.execute({ specification: 's' }, { conversationId: 'run', taskId: 'run' }, {});
  assert.equal(sandboxBodies[0].render, expected ? true : undefined);
  assert.equal(judgeBodies[0].address, 'sb-s.sandboxes.svc:8080');
  if (expected) assert.equal(judgeBodies[0].renderAddress, 'sb-s.sandboxes.svc:8090');
  // Integration judging takes the same decision from the feature's brief.
  assert.ok(sandboxBodies.slice(1).every((body) => body.render === (expected ? true : undefined)));
  if (expected) assert.ok(judgeBodies.slice(1).every((body) => body.renderAddress === 'sb-s.sandboxes.svc:8090'));
  else assert.ok(judgeBodies.slice(1).every((body) => !('renderAddress' in body)));
});

for (const [brief, expected] of [['Reviews: ui', true], ['Reviews: ux', true], ['Reviews: code, safety', false], ['no reviews line', false]] as const) {
  test(`needsRender is ${expected} for ${brief}`, () => assert.equal(needsRender(`Brief\n${brief}`), expected));
}

test('a journey of a ui feature asks for a renderer and gives its address to the judge', async () => {
  for (const [render, expected] of [[true, true], [false, undefined]] as const) {
    sandboxBodies.length = 0;
    judgeBodies.length = 0;
    const peers = { coders: new CoderPool(codersOf(['coder'])), plannerUrl: '', reviewerUrl: '', integratorUrl: url, judgeUrl: url, launcherUrl: url, codeRepo: repo, observer: '', reviewMerge: 'advisory' as const };
    const journeys = new Factory(peers, 'run', () => {});
    Object.assign(journeys, { tip: async () => 'f'.repeat(40) });
    await journeys.judgeJourneys('run', 1, [{ name: 'signup', render }]);
    assert.equal(sandboxBodies[0].render, expected);
    assert.equal(judgeBodies[0].renderAddress, render ? 'sb-s.sandboxes.svc:8090' : undefined);
  }
});
