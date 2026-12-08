import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildFeedback, CoderPool, coderRequest, lastSha } from './orchestrator.ts';

const OLD_SHA = 'a'.repeat(40);
const NEW_SHA = 'b'.repeat(40);

test('the delivered commit is the last full SHA in the coder reply', () => {
  assert.equal(lastSha(`Was at ${OLD_SHA}, pushed agents/coder-0/greet at ${NEW_SHA}.`), NEW_SHA);
  assert.equal(lastSha('Pushed at 0bd3e71.'), undefined);
});

test('a coder pod takes one delivery at a time and waiting deliveries get the next free pod', async () => {
  const deliveries = 5;
  const pool = new CoderPool(['coder-0', 'coder-1']);
  const busy = new Set<string>();
  const used: string[] = [];
  const deliver = () => pool.use(async (url) => {
    assert.ok(!busy.has(url), `${url} got two deliveries at once`);
    busy.add(url);
    used.push(url);
    await new Promise((resolve) => setImmediate(resolve));
    busy.delete(url);
  });
  await Promise.all(Array.from({ length: deliveries }, deliver));
  assert.deepEqual(new Set(used), new Set(['coder-0', 'coder-1']));
  assert.equal(used.length, deliveries);
});

test('build feedback carries the log of the failed phase', () => {
  const failedBuild = { id: 'sb', status: 'failed', address: '', phases: { fetch: 'succeeded', build: 'failed' }, buildLog: 'npm ERR! missing script' };
  assert.match(buildFeedback(failedBuild), /build phase failed[\s\S]*npm ERR! missing script/);
  const crashedRun = { ...failedBuild, phases: { fetch: 'succeeded', build: 'succeeded', run: 'failed' } };
  assert.match(buildFeedback(crashedRun), /exited with an error/);
});

test('a rework request repeats the brief before the feedback', () => {
  assert.equal(coderRequest('greet', 'Say hello.', ''), 'Feature: greet\n\nSay hello.');
  assert.match(coderRequest('greet', 'Say hello.', '- greets by name'), /^Feature: greet\n\nSay hello\.\n\n## Rework[\s\S]*- greets by name$/);
});
