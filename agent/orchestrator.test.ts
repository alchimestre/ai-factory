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

const NO_PEERS = { plannerUrl: '', reviewerUrl: '', integratorUrl: '', judgeUrl: '', launcherUrl: '', observer: '' };
const PASS = { verdict: 'pass', passed: 1, failed: [], unsure: [] };

// A fake integrator and launcher: every merge succeeds, promotes, and gets the candidate's ready sandbox.
function integratingFactory(conflicts: string[] = []) {
  const coders = { normal: new CoderPool([]), fast: new CoderPool([]) };
  const factory = new Factory({ coders, ...NO_PEERS }, 'run', () => {});
  const built: string[] = [];
  const destroyed: string[] = [];
  const merged = new Set<string>();
  let head = 0;
  Object.assign(factory, {
    call: async (_base: string, path: string, init?: { body?: string }) => {
      const body = JSON.parse(init?.body ?? '{}');
      if (path === '/merges') {
        if (conflicts.includes(body.feature)) return { status: 'conflict', files: ['server.js'] };
        if (merged.has(body.sha)) return { status: 'already integrated', integration: String(head).repeat(40) };
        merged.add(body.sha);
        head += 1;
        return { status: 'merged', candidate: String(head).repeat(40) };
      }
      if (path === '/promotions') return { integration: body.candidate };
      return { id: path.split('/').at(-1), status: destroyed.includes(path.split('/').at(-1) ?? '') ? 'destroying' : 'ready' };
    },
    runSandbox: async (sha: string) => {
      built.push(sha);
      return { id: `sb-${sha.slice(0, 1)}`, status: 'ready', phases: {}, address: 'app' };
    },
    destroy: async (sandbox: { id: string }) => {
      destroyed.push(sandbox.id);
    },
    askJudge: async () => PASS,
  });
  return { factory, built, destroyed };
}

test('a recheck of an unchanged integration head judges a fresh sandbox, not one an earlier judgement left state in', async () => {
  const { factory, built, destroyed } = integratingFactory();
  await factory.integrate([{ feature: 'greet', branch: 'agents/coder-0/greet', sha: OLD_SHA }]);
  assert.deepEqual(destroyed, ['sb-1']);
  const recheck = await factory.integrate([{ feature: 'greet', branch: 'agents/coder-0/greet', sha: OLD_SHA }]);
  assert.match(recheck.text, /greet: pass/);
  assert.deepEqual(built, ['1'.repeat(40), '1'.repeat(40)]);
  assert.deepEqual(destroyed, ['sb-1', 'sb-1']);
});

test('a conflicting merge leaves integration alone and returns rework for the coder', async () => {
  const { factory } = integratingFactory(['todos']);
  const integration = await factory.integrate([{ feature: 'todos', branch: 'agents/coder-1/todos', sha: NEW_SHA }]);
  assert.match(integration.text, /todos: conflicts with integration in server\.js/);
  assert.match(integration.rework.todos, /git_merge[\s\S]*server\.js|server\.js[\s\S]*git_merge/);
});

test('a rework delivery sends the coder back to the earlier branch with the feedback', async () => {
  const fastUrl = 'https://coder-fast-0.coder-fast.agents.svc:8443';
  const coders = { normal: new CoderPool([]), fast: new CoderPool([fastUrl]) };
  const factory = new Factory({ coders, ...NO_PEERS }, 'run', () => {});
  const asked: string[] = [];
  Object.assign(factory, {
    askCoder: async (_url: string, _messageId: string, text: string) => {
      asked.push(text);
      return `Pushed at ${NEW_SHA}`;
    },
    check: async () => ({ outcome: 'Delivered agents/coder-fast-0/todos' }),
  });
  const rework = { feedback: 'Your branch conflicts with integration in server.js.', startFrom: 'agents/coder-1/todos' };
  const delivery = await factory.deliver('todos', 'List todos.', 'todos', 'fast', rework);
  assert.equal(delivery.delivered, true);
  assert.match(asked[0], /from: "agents\/coder-1\/todos"[\s\S]*conflicts with integration in server\.js/);
});
