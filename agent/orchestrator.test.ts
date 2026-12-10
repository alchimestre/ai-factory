import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildFeedback, CoderPool, codersOf, coderRequest, Factory, lastSha } from './orchestrator.ts';

const OLD_SHA = 'a'.repeat(40);
const NEW_SHA = 'b'.repeat(40);

test('the delivered commit is the last full SHA in the coder reply', () => {
  assert.equal(lastSha(`Was at ${OLD_SHA}, pushed agents/coder-0/greet at ${NEW_SHA}.`), NEW_SHA);
  assert.equal(lastSha('Pushed at 0bd3e71.'), undefined);
});

test('a coder pod takes one delivery at a time and waiting deliveries get the next free pod', async () => {
  const deliveries = 5;
  const pool = new CoderPool(codersOf(['url-0', 'url-1']));
  const busy = new Set<string>();
  const used: string[] = [];
  const deliver = () => pool.use(async ({ name }) => {
    assert.ok(!busy.has(name), `${name} got two deliveries at once`);
    busy.add(name);
    used.push(name);
    await new Promise((resolve) => setImmediate(resolve));
    busy.delete(name);
  });
  await Promise.all(Array.from({ length: deliveries }, deliver));
  assert.deepEqual(new Set(used), new Set(['coder-0', 'coder-1']));
  assert.equal(used.length, deliveries);
});

test('a failed round goes back to the same coder with the feedback, on its own branch', async () => {
  const coderUrl = 'http://localhost:60365';
  const factory = new Factory({ coders: new CoderPool(codersOf([coderUrl])), plannerUrl: '', reviewerUrl: '', integratorUrl: '', judgeUrl: '', launcherUrl: '', observer: '' }, 'run', () => {});
  const asked: { url: string; text: string }[] = [];
  const verdicts = [{ feedback: '- greets by name' }, { outcome: 'Delivered agents/coder-0/greet' }];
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
  assert.deepEqual(asked.map(({ url }) => url), [coderUrl, coderUrl]);
  assert.equal(delivery.branch, 'agents/coder-0/greet');
  assert.match(asked[1].text, /branch already holds your last attempt[\s\S]*- greets by name/);
});

test('build feedback carries the log of the failed phase', () => {
  const failedBuild = { id: 'sb', status: 'failed', address: '', phases: { fetch: 'succeeded', build: 'failed' }, failureLog: 'npm ERR! missing script', expiresAt: 0 };
  assert.match(buildFeedback(failedBuild), /build phase failed[\s\S]*npm ERR! missing script/);
  const crashedRun = { ...failedBuild, phases: { fetch: 'succeeded', build: 'succeeded', run: 'failed' } };
  assert.match(buildFeedback(crashedRun), /exited with an error/);
  assert.throws(() => buildFeedback({ ...failedBuild, phases: { fetch: 'failed' } }), /could not fetch the commit/);
});

test('a rework request repeats the brief before the feedback', () => {
  assert.equal(coderRequest('greet', 'Say hello.', ''), 'Feature: greet\n\nSay hello.');
  assert.match(coderRequest('greet', 'Say hello.', '- greets by name'), /^Feature: greet\n\nSay hello\.\n\n## Rework[\s\S]*- greets by name$/);
});

const NO_PEERS = { plannerUrl: '', reviewerUrl: '', integratorUrl: '', judgeUrl: '', launcherUrl: '', observer: '' };
const PASS = { verdict: 'pass', passed: 1, failed: [], unsure: [] };

// A fake integrator and launcher: every merge succeeds and gets a ready sandbox; `stalePromotions` are refused first.
function integratingFactory({ conflicts = [] as string[], sameTree = false, stalePromotions = 0 } = {}) {
  const factory = new Factory({ coders: new CoderPool([]), ...NO_PEERS }, 'run', () => {});
  const built: string[] = [];
  const destroyed: string[] = [];
  const integrated = new Set<string>();
  let head = 0;
  let refusals = stalePromotions;
  Object.assign(factory, {
    call: async (_base: string, path: string, init?: { body?: string }) => {
      const body = JSON.parse(init?.body ?? '{}');
      if (path === '/promotions') {
        if (refusals-- > 0) return { error: 'integration moved past the base; merge again' };
        return { integration: body.candidate };
      }
      if (conflicts.includes(body.feature)) return { status: 'conflict', files: ['server.js'] };
      if (integrated.has(body.sha)) return { status: 'already integrated', integration: String(head).repeat(40) };
      if (refusals === 0) integrated.add(body.sha);
      head += 1;
      return { status: 'merged', candidate: String(head).repeat(40), sameTree };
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

const GREET = { feature: 'greet', branch: 'agents/coder-0/greet', sha: OLD_SHA };
const TODOS = { feature: 'todos', branch: 'agents/coder-1/todos', sha: NEW_SHA };

test('a merge that changes the delivered code is built before it is promoted, and its sandbox is destroyed', async () => {
  const { factory, built, destroyed } = integratingFactory();
  const merged = await factory.merge([GREET]);
  assert.equal(merged.head, '1'.repeat(40));
  assert.deepEqual(built, ['1'.repeat(40)]);
  assert.deepEqual(destroyed, ['sb-1']);
});

test('a merge that leaves the delivered code unchanged is promoted without another build', async () => {
  const { factory, built } = integratingFactory({ sameTree: true });
  const merged = await factory.merge([GREET]);
  assert.deepEqual(merged.integrated, ['greet']);
  assert.deepEqual(built, []);
});

test('a candidate that integration moved past is merged again', async () => {
  const { factory } = integratingFactory({ sameTree: true, stalePromotions: 1 });
  const merged = await factory.merge([GREET]);
  assert.equal(merged.head, '2'.repeat(40));
  const stuck = await integratingFactory({ sameTree: true, stalePromotions: 3 }).factory.merge([GREET]);
  assert.match(stuck.lines[0], /did not move after 3 merges/);
  assert.equal(stuck.head, undefined);
});

test('each integrated feature is judged on its own fresh sandbox of the final head', async () => {
  const { factory, built, destroyed } = integratingFactory({ sameTree: true });
  const integration = await factory.integrate([GREET, TODOS]);
  assert.match(integration.text, /greet: pass[\s\S]*todos: pass/);
  assert.deepEqual(built, ['2'.repeat(40), '2'.repeat(40)]);
  assert.deepEqual(destroyed, ['sb-2', 'sb-2']);
});

test('a conflicting merge leaves integration alone and returns rework for the coder', async () => {
  const { factory } = integratingFactory({ conflicts: ['todos'] });
  const integration = await factory.integrate([{ feature: 'todos', branch: 'agents/coder-1/todos', sha: NEW_SHA }]);
  assert.match(integration.text, /todos: conflicts with integration in server\.js/);
  assert.match(integration.rework.todos, /git_merge[\s\S]*server\.js|server\.js[\s\S]*git_merge/);
});

test('a rework delivery sends the coder back to the earlier branch with the feedback', async () => {
  const factory = new Factory({ coders: new CoderPool([{ name: 'coder-2', url: 'https://coder-2.coder.agents.svc:8443' }]), ...NO_PEERS }, 'run', () => {});
  const asked: string[] = [];
  Object.assign(factory, {
    askCoder: async (_url: string, _messageId: string, text: string) => {
      asked.push(text);
      return `Pushed at ${NEW_SHA}`;
    },
    check: async () => ({ outcome: 'Delivered agents/coder-2/todos' }),
  });
  const rework = { feedback: 'Your branch conflicts with integration in server.js.', startFrom: 'agents/coder-1/todos' };
  const delivery = await factory.deliver('todos', 'List todos.', 'todos', rework);
  assert.equal(delivery.delivered, true);
  assert.match(asked[0], /from: "agents\/coder-1\/todos"[\s\S]*conflicts with integration in server\.js/);
});
