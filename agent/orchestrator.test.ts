import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildFeedback, CoderPool, coderRequest, Factory, lastSha } from './orchestrator.ts';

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

test('a normal delivery that fails its first round goes to the fast pool, which continues the first branch', async () => {
  const normalUrl = 'https://coder-0.coder.agents.svc:8443';
  const fastUrl = 'https://coder-fast-0.coder-fast.agents.svc:8443';
  const coders = { normal: new CoderPool([normalUrl]), fast: new CoderPool([fastUrl]) };
  const factory = new Factory({ coders, plannerUrl: '', reviewerUrl: '', integratorUrl: '', judgeUrl: '', launcherUrl: '', observer: '' }, 'run', () => {});
  const asked: { url: string; text: string }[] = [];
  const verdicts = [{ feedback: '- greets by name' }, { outcome: 'Delivered agents/coder-fast-0/greet' }];
  Object.assign(factory, {
    askCoder: async (url: string, _messageId: string, text: string) => {
      asked.push({ url, text });
      return `Pushed at ${String(asked.length).repeat(40)}`;
    },
    check: async () => verdicts.shift(),
  });
  const delivery = await factory.deliver('greet', 'Say hello.');
  assert.equal(delivery.delivered, true);
  assert.equal(delivery.rounds, 2);
  assert.deepEqual(asked.map(({ url }) => url), [normalUrl, fastUrl]);
  assert.match(asked[1].text, /from: "agents\/coder-0\/greet"[\s\S]*- greets by name/);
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
