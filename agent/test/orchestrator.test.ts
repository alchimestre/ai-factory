import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, test } from 'node:test';
import { CoderPool, codersOf } from '../coder-pool.ts';
import { buildFeedback, coderRequest, Factory } from '../orchestrator.ts';

Object.assign(process.env, { GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' });

const OLD_SHA = 'a'.repeat(40);
const NEW_SHA = 'b'.repeat(40);

const INTEGRATION_HEAD = 'c'.repeat(40);

// A factory whose coder replies with `replies` and whose remote branch tips are `tips`, one per round.
function tippedFactory(replies: string[], tips: (string | null | Error)[]) {
  const factory = new Factory({ coders: new CoderPool(codersOf(['http://localhost:60365'])), ...NO_PEERS }, 'run', () => {});
  const checked: string[] = [];
  Object.assign(factory, {
    ask: async () => replies.shift(),
    tip: async (branch: string) => {
      if (branch === 'integration') return INTEGRATION_HEAD;
      const tip = tips.shift();
      if (tip instanceof Error) throw tip;
      return tip;
    },
    check: async (_feature: string, _commit: string, sha: string) => {
      checked.push(sha);
      return { feedback: 'again' };
    },
  });
  return { factory, checked };
}

test('the delivered commit is the branch tip, whatever SHAs the reply quotes', async () => {
  const { factory, checked } = tippedFactory([`Merge base ${OLD_SHA}, integration ${INTEGRATION_HEAD}, pushed ${OLD_SHA}.`, 'Done, no SHA.'], [NEW_SHA, OLD_SHA, null]);
  const delivery = await factory.deliver('greet', 'Say hello.');
  assert.deepEqual(checked.slice(0, 2), [NEW_SHA, OLD_SHA]);
  assert.equal(delivery.delivered, false);
});

test('a tip equal to the integration head or the last built tip is not delivered', async () => {
  const unchanged = tippedFactory(['x', 'y', 'z'], [INTEGRATION_HEAD, INTEGRATION_HEAD, INTEGRATION_HEAD]);
  const first = await unchanged.factory.deliver('greet', 'Say hello.');
  assert.equal(first.rounds, 3);
  assert.match(first.text, /pushed no new commit/);
  assert.deepEqual(unchanged.checked, []);
  const repeated = tippedFactory(['x', 'y', 'z'], [NEW_SHA, NEW_SHA, NEW_SHA]);
  const second = await repeated.factory.deliver('greet', 'Say hello.');
  assert.equal(second.rounds, 3);
  assert.match(second.text, /pushed no new commit/);
  assert.deepEqual(repeated.checked, [NEW_SHA]);
});

test('a force-pushed tip that differs from the last built one is delivered', async () => {
  const { factory, checked } = tippedFactory(['x', 'y', 'z'], [NEW_SHA, OLD_SHA, NEW_SHA]);
  await factory.deliver('greet', 'Say hello.');
  assert.deepEqual(checked, [NEW_SHA, OLD_SHA, NEW_SHA]);
});

test('a missing branch gets the nothing-pushed message', async () => {
  const { factory, checked } = tippedFactory(['x', 'y', 'z'], [null, null, null]);
  const delivery = await factory.deliver('greet', 'Say hello.');
  assert.match(delivery.text, /^Not delivered: in round 3 the coder pushed no new commit\. Its reply:\nz$/);
  assert.deepEqual(checked, []);
});

test('a round without a new commit is sent back with feedback while rounds remain', async () => {
  const { factory } = tippedFactory(['x', 'y'], [null, null, null]);
  const requests: string[] = [];
  Object.assign(factory, { ask: async (_url: string, _id: string, request: string) => (requests.push(request), 'r') });
  const delivery = await factory.deliver('greet', 'Say hello.');
  assert.equal(requests.length, 3);
  assert.match(requests[1], /The round ended without a new commit on the branch\. Commit and push your work with git_push and a commit message\./);
  assert.equal(delivery.rounds, 3);
});

test('a failed branch lookup rejects the delivery for the factory-error path', async () => {
  const { factory } = tippedFactory(['x'], [new Error('auth failed')]);
  await assert.rejects(factory.deliver('greet', 'Say hello.'), /auth failed/);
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
  const factory = new Factory({ coders: new CoderPool(codersOf([coderUrl])), ...NO_PEERS }, 'run', () => {});
  const asked: { url: string; text: string }[] = [];
  const verdicts = [{ feedback: '- greets by name' }, { outcome: 'Delivered agents/coder-0/greet' }];
  Object.assign(factory, {
    ask: async (url: string, _messageId: string, text: string) => {
      asked.push({ url, text });
      return 'Pushed.';
    },
    tip: async (branch: string) => (branch === 'integration' ? INTEGRATION_HEAD : String(asked.length).repeat(40)),
    check: async () => verdicts.shift(),
  });
  const delivery = await factory.deliver('greet', 'Say hello.');
  assert.equal(delivery.delivered, true);
  assert.equal(delivery.rounds, 2);
  assert.deepEqual(asked.map(({ url }) => url), [coderUrl, coderUrl]);
  assert.equal(delivery.branch, 'agents/coder-0/greet');
  assert.match(asked[1].text, /branch already holds your last attempt[\s\S]*- greets by name/);
  assert.deepEqual(delivery.history, ['- greets by name']);
});

test('a redelivery resumed with rework feedback counts it as history even when it succeeds at once', async () => {
  const coderUrl = 'http://localhost:60365';
  const factory = new Factory({ coders: new CoderPool(codersOf([coderUrl])), ...NO_PEERS }, 'run', () => {});
  Object.assign(factory, {
    ask: async () => 'Pushed.',
    tip: async (branch: string) => (branch === 'integration' ? INTEGRATION_HEAD : NEW_SHA),
    check: async () => ({ outcome: 'Delivered agents/coder-0/greet' }),
  });
  const delivery = await factory.deliver('greet', 'Say hello.', 'greet', { feedback: 'conflicts with integration', startFrom: 'agents/coder-1/greet' });
  assert.equal(delivery.rounds, 1);
  assert.deepEqual(delivery.history, ['conflicts with integration']);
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

const NO_PEERS = { plannerUrl: '', reviewerUrl: '', integratorUrl: '', judgeUrl: '', launcherUrl: '', codeRepo: '', observer: '', reviewMerge: 'advisory' as const };
const PASS = { verdict: 'pass', passed: 1, failed: [], unsure: [] };

// A fake integrator and launcher: every merge succeeds and gets a ready sandbox; `stalePromotions` are refused first.
function integratingFactory({ conflicts = [] as string[], sameTree = false, stalePromotions = 0 } = {}) {
  const factory = new Factory({ coders: new CoderPool([]), ...NO_PEERS }, 'run', () => {});
  const built: string[] = [];
  const apps: string[] = [];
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
    freshApp: async (sandbox: { id: string }, name: string) => {
      apps.push(name);
      return { ...sandbox, id: `${sandbox.id}-app-${name}` };
    },
    destroy: async (sandbox: { id: string }) => {
      destroyed.push(sandbox.id);
    },
    askJudge: async () => PASS,
  });
  return { factory, built, apps, destroyed };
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

test('the final head is built once and each integrated feature is judged on its own fresh app of it', async () => {
  const { factory, built, apps, destroyed } = integratingFactory({ sameTree: true });
  const integration = await factory.integrate([GREET, TODOS]);
  assert.match(integration.text, /greet: pass[\s\S]*todos: pass/);
  assert.deepEqual(built, ['2'.repeat(40)]);
  assert.deepEqual(apps, ['a1']);
  assert.deepEqual(destroyed, ['sb-2']);
});

const DELAY_MS = 300;
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function concurrentFactory(status = 'ready') {
  const { factory } = integratingFactory({ sameTree: true });
  const created: string[] = [];
  const tags: (string | undefined)[] = [];
  const apps: string[] = [];
  const destroyed: string[] = [];
  Object.assign(factory, {
    runSandbox: async (_sha: string, tag?: string) => {
      tags.push(tag);
      await wait(DELAY_MS);
      const id = `sb-${tag}`;
      created.push(id);
      return { id, status, phases: { fetch: 'succeeded', build: 'failed' }, address: 'x0', failureLog: 'boom' };
    },
    freshApp: async (sandbox: { id: string }, name: string) => {
      apps.push(name);
      return { ...sandbox, id: `${sandbox.id}-app-${name}`, address: `x${name.slice(1)}` };
    },
    destroy: async (sandbox: { id: string }) => {
      destroyed.push(sandbox.id);
    },
    // Earlier features take longer, so later ones finish first.
    askJudge: async (_feature: string, address: string) => {
      await wait(DELAY_MS / 3 * (2 - Number(address[1])));
      return PASS;
    },
  });
  return { factory, created, tags, apps, destroyed };
}

const MORE = { feature: 'more', branch: 'agents/coder-2/more', sha: 'd'.repeat(40) };

test('integration judging builds once, judges every feature at once on its own app, keeps feature order and destroys the sandbox', async () => {
  const { factory, tags, apps, created, destroyed } = concurrentFactory();
  const started = Date.now();
  const integration = await factory.integrate([GREET, TODOS, MORE]);
  assert.ok(Date.now() - started < DELAY_MS * 2);
  assert.deepEqual(tags, ['final']);
  assert.deepEqual(apps, ['a1', 'a2']);
  assert.match(integration.text, /greet: pass[\s\S]*todos: pass[\s\S]*more: pass/);
  assert.deepEqual(destroyed.sort(), created.sort());
});

test('a build failure or an app that serves nothing is reported once and every sandbox is destroyed', async () => {
  for (const [status, pattern] of [['failed', /fails its build/g], ['built', /the app serves nothing/g]] as const) {
    const { factory, created, destroyed } = concurrentFactory(status);
    const integration = await factory.integrate([GREET, TODOS, MORE]);
    assert.equal(integration.text.match(pattern)?.length, 1);
    assert.equal(created.length, 1);
    assert.deepEqual(destroyed.sort(), created.sort());
  }
});

test('a conflicting merge leaves integration alone and returns rework for the coder', async () => {
  const { factory } = integratingFactory({ conflicts: ['todos'] });
  const integration = await factory.integrate([{ feature: 'todos', branch: 'agents/coder-1/todos', sha: NEW_SHA }]);
  assert.match(integration.text, /todos: conflicts with integration in server\.js/);
  assert.match(integration.rework.todos, /git_merge[\s\S]*server\.js|server\.js[\s\S]*git_merge/);
});

test('a merge the integrator fails on is a factory error: it throws and sends the coder no rework', async () => {
  const factory = new Factory({ coders: new CoderPool([]), ...NO_PEERS }, 'run', () => {});
  const asked: string[] = [];
  Object.assign(factory, {
    call: async () => {
      throw new Error('integrator replied 500: refusing to merge unrelated histories');
    },
    ask: async (_url: string, _messageId: string, text: string) => {
      asked.push(text);
      return '';
    },
  });
  await assert.rejects(factory.merge([GREET]), /unrelated histories/);
  await assert.rejects(factory.integrate([GREET]), /unrelated histories/);
  assert.deepEqual(asked, []);
});

test('a rework delivery sends the coder back to the earlier branch with the feedback', async () => {
  const factory = new Factory({ coders: new CoderPool([{ name: 'coder-2', url: 'https://coder-2.coder.agents.svc:8443' }]), ...NO_PEERS }, 'run', () => {});
  const asked: string[] = [];
  Object.assign(factory, {
    ask: async (_url: string, _messageId: string, text: string) => {
      asked.push(text);
      return 'Pushed.';
    },
    tip: async (branch: string) => (branch === 'integration' ? INTEGRATION_HEAD : NEW_SHA),
    check: async () => ({ outcome: 'Delivered agents/coder-2/todos' }),
  });
  const rework = { feedback: 'Your branch conflicts with integration in server.js.', startFrom: 'agents/coder-1/todos' };
  const delivery = await factory.deliver('todos', 'List todos.', 'todos', rework);
  assert.equal(delivery.delivered, true);
  assert.match(asked[0], /from: "agents\/coder-1\/todos"[\s\S]*conflicts with integration in server\.js/);
});

// Teardown and launcher replies, with a stubbed fetch and no network.
const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

type Call = { url: string; method: string };
function launcherFactory(fetchStub: (url: string, init: RequestInit) => Promise<Response> | Response) {
  const logs: { event: string; fields: Record<string, unknown> }[] = [];
  const factory = new Factory({ coders: new CoderPool([]), ...NO_PEERS, launcherUrl: 'http://launcher.test' }, 'run', (event, fields) => {
    logs.push({ event, fields: fields as Record<string, unknown> });
  });
  const calls: Call[] = [];
  globalThis.fetch = (async (url: string, init: RequestInit) => {
    calls.push({ url, method: init.method ?? 'GET' });
    return fetchStub(url, init);
  }) as typeof fetch;
  return { factory, logs, calls };
}

const READY = { id: 'sb-1', status: 'ready', phases: {}, address: 'app', expiresAt: 0 };

function stubbedRound(factory: Factory, judge: () => Promise<unknown>) {
  Object.assign(factory, { runSandbox: async () => READY, askJudge: judge, tip: async () => INTEGRATION_HEAD });
  return (factory as unknown as { check: (f: string, c: string, s: string) => Promise<unknown> }).check('greet', 'commit', NEW_SHA);
}

function rebuildingFactory(judgements: (() => unknown)[]) {
  const factory = new Factory({ coders: new CoderPool([]), ...NO_PEERS }, 'run', () => {});
  const built: string[] = [];
  Object.assign(factory, {
    tip: async () => INTEGRATION_HEAD,
    runSandbox: async (sha: string, tag?: string) => {
      built.push(tag === undefined ? sha : `${sha} ${tag}`);
      return READY;
    },
    destroy: async () => {},
    askJudge: async () => judgements.shift()?.(),
  });
  const check = () => (factory as unknown as { check: (f: string, c: string, s: string) => Promise<unknown> }).check('greet', 'commit', NEW_SHA);
  return { built, check };
}

const CLASSIFIER_FAILURE = () => {
  throw Object.assign(new Error('http://judge/verdicts replied 422: classifier: overloaded'), { reply: { error: 'classifier: overloaded', kind: 'classifier' } });
};

test('the same message text without kind is not a classifier error, thrown or in a verdict', async () => {
  const thrown = rebuildingFactory([() => { throw Object.assign(new Error('replied 422: classifier: overloaded'), { reply: { error: 'classifier: overloaded' } }); }]);
  await assert.rejects(thrown.check(), /classifier: overloaded/);
  assert.deepEqual(thrown.built, [NEW_SHA]);
  const inVerdict = rebuildingFactory([() => ({ verdict: 'fail', passed: 0, failed: [], unsure: [], error: 'classifier: overloaded' })]);
  assert.match(JSON.stringify(await inVerdict.check()), /could not check/);
  assert.deepEqual(inVerdict.built, [NEW_SHA]);
});

test('a classifier error rebuilds the same commit once and the re-judged pass delivers', async () => {
  const { built, check } = rebuildingFactory([CLASSIFIER_FAILURE, () => PASS]);
  assert.match(((await check()) as { passed: string }).passed, /1 acceptance scenarios pass/);
  assert.deepEqual(built, [NEW_SHA, `${NEW_SHA} rejudge`]);
});

test('a second classifier error stops as the first would have, after one rebuild', async () => {
  const { built, check } = rebuildingFactory([CLASSIFIER_FAILURE, CLASSIFIER_FAILURE]);
  await assert.rejects(check(), /classifier: overloaded/);
  assert.deepEqual(built, [NEW_SHA, `${NEW_SHA} rejudge`]);
});

test('a failing verdict and a non-classifier error are not rebuilt', async () => {
  const failing = rebuildingFactory([() => ({ verdict: 'fail', passed: 0, failed: [{ behaviour: 'x', observed: { status: null, body: '' } }], unsure: [] })]);
  assert.match(((await failing.check()) as { feedback: string }).feedback, /- x\n  No response came/);
  assert.deepEqual(failing.built, [NEW_SHA]);
  const down = rebuildingFactory([() => { throw new Error('judge down'); }]);
  await assert.rejects(down.check(), /judge down/);
  assert.deepEqual(down.built, [NEW_SHA]);
});

test('failed feedback shows the status and a fenced body, cut to 600 characters', async () => {
  const failing = rebuildingFactory([() => ({ verdict: 'fail', passed: 0, failed: [{ behaviour: 'x', observed: { status: 500, body: `boom${'z'.repeat(2000)}` } }], unsure: [] })]);
  const { feedback } = (await failing.check()) as { feedback: string };
  assert.match(feedback, /The acceptance check found these behaviours missing or wrong:\n- x\n  The app answered 500\n  ```\nboomz+\n  ```$/);
  assert.equal(feedback.match(/z/g)?.length, 596);
  assert.doesNotMatch(feedback, /No response came/);
});

test('an error that merely mentions the classifier is not rebuilt, whether thrown or in a verdict', async () => {
  const thrown = rebuildingFactory([() => { throw new Error('the classifier word in a transport failure'); }]);
  await assert.rejects(thrown.check(), /transport failure/);
  assert.deepEqual(thrown.built, [NEW_SHA]);
  const inVerdict = rebuildingFactory([() => ({ verdict: 'fail', passed: 0, failed: [], unsure: [], error: 'scenarios unreadable' })]);
  assert.match(JSON.stringify(await inVerdict.check()), /could not check/);
  assert.deepEqual(inVerdict.built, [NEW_SHA]);
});

test('a classifier error in a verdict is rebuilt like a thrown one', async () => {
  const error = { verdict: 'fail', passed: 0, failed: [], unsure: [], error: 'classifier: overloaded', kind: 'classifier' };
  const { built, check } = rebuildingFactory([() => error, () => PASS]);
  assert.ok('passed' in ((await check()) as object));
  assert.deepEqual(built, [NEW_SHA, `${NEW_SHA} rejudge`]);
});

test('a rebuild that fails to build returns the build feedback', async () => {
  const factory = new Factory({ coders: new CoderPool([]), ...NO_PEERS }, 'run', () => {});
  const sandboxes = [READY, { id: 'sb-2', status: 'failed', phases: { build: 'failed' }, failureLog: 'boom', address: '', expiresAt: 0 }];
  Object.assign(factory, { tip: async () => INTEGRATION_HEAD, runSandbox: async () => sandboxes.shift(), destroy: async () => {}, askJudge: async () => CLASSIFIER_FAILURE() });
  const checked = await (factory as unknown as { check: (f: string, c: string, s: string) => Promise<unknown> }).check('greet', 'commit', NEW_SHA);
  assert.ok('feedback' in (checked as object));
});

test('a classifier error costs no coder message and no round, and the rebuild is not a new delivery', async () => {
  const factory = new Factory({ coders: new CoderPool([{ name: 'coder-2', url: 'https://coder-2.coder.agents.svc:8443' }]), ...NO_PEERS }, 'run', () => {});
  const asked: string[] = [];
  const judgements = [CLASSIFIER_FAILURE, () => PASS];
  const built: string[] = [];
  Object.assign(factory, {
    ask: async (_url: string, _id: string, text: string) => {
      asked.push(text);
      return 'Pushed.';
    },
    tip: async (branch: string) => (branch === 'integration' ? INTEGRATION_HEAD : NEW_SHA),
    runSandbox: async (sha: string, tag?: string) => {
      built.push(tag === undefined ? sha : `${sha} ${tag}`);
      return READY;
    },
    destroy: async () => {},
    askJudge: async () => judgements.shift()?.(),
    review: async () => ({ outcome: 'Delivered agents/coder-2/greet' }),
  });
  const delivery = await factory.deliver('greet', 'Greet.');
  assert.equal(delivery.delivered, true);
  assert.equal(delivery.rounds, 1);
  assert.equal(asked.length, 1);
  assert.deepEqual(built, [NEW_SHA, `${NEW_SHA} rejudge`]);
});

test('a destroy that rejects is logged with the sandbox id and the successful round still returns its verdict', async () => {
  const { factory, logs } = launcherFactory(() => {
    throw new TypeError('fetch failed');
  });
  const checked = await stubbedRound(factory, async () => PASS);
  assert.match((checked as { passed: string }).passed, /1 acceptance scenarios pass/);
  const failure = logs.find(({ event }) => event === 'sandbox destroy failed');
  assert.equal(failure?.fields.sandbox, 'sb-1');
  assert.match(String(failure?.fields.error), /fetch failed/);
});

test('a destroy 500 is logged and the round that threw still throws its own error', async () => {
  const { factory, logs } = launcherFactory(() => new Response('<h1>boom</h1>', { status: 500 }));
  await assert.rejects(stubbedRound(factory, async () => { throw new Error('judge down'); }), /^Error: judge down$/);
  const failure = logs.find(({ event }) => event === 'sandbox destroy failed');
  assert.equal(failure?.fields.sandbox, 'sb-1');
  assert.match(String(failure?.fields.error), /500/);
});

test('a destroy whose log call throws still lets the round return', async () => {
  const factory = new Factory({ coders: new CoderPool([]), ...NO_PEERS, launcherUrl: 'http://launcher.test' }, 'run', (event) => {
    if (event === 'sandbox destroy failed') throw new Error('log broken');
  });
  globalThis.fetch = (async () => new Response('no', { status: 500 })) as typeof fetch;
  const checked = await stubbedRound(factory, async () => PASS);
  assert.ok('passed' in (checked as object));
});

test('a non-2xx reply with an HTML body throws an error with the status and the first 200 characters', async () => {
  const html = `<html>${'x'.repeat(500)}</html>`;
  const { factory } = launcherFactory(() => new Response(html, { status: 502 }));
  const request = (factory as unknown as { request: (b: string, p: string) => Promise<unknown> }).request.bind(factory);
  await assert.rejects(request('http://launcher.test', '/sandboxes'), (error: Error) => {
    assert.ok(!(error instanceof SyntaxError));
    assert.match(error.message, /502/);
    assert.ok(error.message.includes(html.slice(0, 200)));
    assert.ok(!error.message.includes(html.slice(0, 201)));
    return true;
  });
});

test('a non-2xx reply whose body cannot be read says so', async () => {
  const unreadable = { ok: false, status: 503, text: async () => { throw new Error('reset'); } } as unknown as Response;
  const { factory } = launcherFactory(() => unreadable);
  const request = (factory as unknown as { request: (b: string, p: string) => Promise<unknown> }).request.bind(factory);
  await assert.rejects(request('http://launcher.test', '/sandboxes'), /503.*<unreadable body>/);
});

test('a sandbox that is still pending at its expiry is deleted before the timeout error is thrown', async () => {
  const pending = { id: 'sb-9', status: 'building', phases: {}, address: '', expiresAt: Date.now() - 1 };
  const { factory, calls } = launcherFactory((_url, init) => (init.method === 'DELETE' ? new Response('{}') : Response.json(pending)));
  await assert.rejects(
    (factory as unknown as { polledSandbox: (sha: string) => Promise<unknown> }).polledSandbox(NEW_SHA),
    /sandbox sb-9 still building at its expiry/,
  );
  assert.deepEqual(calls.at(-1), { url: 'http://launcher.test/sandboxes/sb-9', method: 'DELETE' });
});

const UNEXPIRED_MS = 60_000;

test('a skeleton build still running at the check deadline is deleted and answered as a hang', async () => {
  const pending = { id: 'sb-9', status: 'building', phases: {}, address: '', expiresAt: Date.now() + UNEXPIRED_MS };
  const { factory, calls } = launcherFactory((_url, init) => (init.method === 'DELETE' ? new Response('{}') : Response.json(pending)));
  const polled = factory as unknown as { polledSandbox: (sha: string, tag?: string, base?: string, deadline?: number) => Promise<unknown> };
  Object.assign(factory, {
    call: async () => ({ candidate: NEW_SHA }),
    runSandbox: (sha: string) => polled.polledSandbox(sha, undefined, undefined, Date.now() - 1),
  });
  assert.match(await factory.checkSkeleton([{ path: 'server.js', content: 'x' }]) ?? '', /did not finish within 240 s: a build step or a test hangs/);
  assert.deepEqual(calls.at(-1), { url: 'http://launcher.test/sandboxes/sb-9', method: 'DELETE' });
});

test('a failing delete at expiry is logged and the timeout error is still thrown', async () => {
  const pending = { id: 'sb-9', status: 'building', phases: {}, address: '', expiresAt: Date.now() - 1 };
  const { factory, logs } = launcherFactory((_url, init) => (init.method === 'DELETE' ? new Response('nope', { status: 500 }) : Response.json(pending)));
  await assert.rejects(
    (factory as unknown as { polledSandbox: (sha: string) => Promise<unknown> }).polledSandbox(NEW_SHA),
    /still building at its expiry/,
  );
  assert.equal(logs.find(({ event }) => event === 'sandbox destroy failed')?.fields.sandbox, 'sb-9');
});

// A real HTTP integrator: every merge succeeds with an unchanged tree; promotions answer with `promotionStatuses` in turn.
async function withIntegrator(promotionStatuses: number[], run: (factory: Factory, promotions: () => number) => Promise<void>) {
  let promoted = 0;
  const server = createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      res.setHeader('Content-Type', 'application/json');
      if (req.url === '/merges') return void res.end(JSON.stringify({ status: 'merged', candidate: NEW_SHA, sameTree: true }));
      const status = promotionStatuses[Math.min(promoted++, promotionStatuses.length - 1)];
      res.statusCode = status;
      res.end(JSON.stringify(status === 200 ? { integration: NEW_SHA } : { error: 'integration moved' }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, resolve));
  try {
    const integratorUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    await run(new Factory({ coders: new CoderPool([]), ...NO_PEERS, integratorUrl }, 'run', () => {}), () => promoted);
  } finally {
    server.close();
  }
}

const DELIVERED = { feature: 'greet', branch: 'agents/coder-0/greet', sha: OLD_SHA };

test('a promotion refused with 409 is merged again and then integrates', async () => {
  await withIntegrator([409, 200], async (factory, promotions) => {
    const merged = await factory.merge([DELIVERED]);
    assert.deepEqual(merged.integrated, ['greet']);
    assert.equal(promotions(), 2);
  });
});

test('promotions always refused with 409 exhaust the merge attempts with the usual text', async () => {
  await withIntegrator([409], async (factory, promotions) => {
    const merged = await factory.merge([DELIVERED]);
    assert.deepEqual(merged.integrated, []);
    assert.match(merged.lines[0], /integration did not move after 3 merges: integration moved/);
    assert.equal(promotions(), 3);
  });
});

const INTEGRATOR_LATENCY_MS = 10;

test('two deliveries integrating at once merge and promote one after the other, so neither candidate goes stale', async () => {
  const calls: string[] = [];
  const server = createServer((req, res) => {
    req.resume();
    req.on('end', async () => {
      calls.push(req.url ?? '');
      await wait(INTEGRATOR_LATENCY_MS);
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify(req.url === '/merges' ? { status: 'merged', candidate: NEW_SHA, sameTree: true } : { integration: NEW_SHA }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, resolve));
  try {
    const integratorUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const factoryOf = (run: string) => new Factory({ coders: new CoderPool([]), ...NO_PEERS, integratorUrl }, run, () => {});
    await Promise.all([factoryOf('a').merge([DELIVERED]), factoryOf('b').merge([{ ...DELIVERED, feature: 'count', branch: 'agents/coder-1/count' }])]);
    assert.deepEqual(calls, ['/merges', '/promotions', '/merges', '/promotions']);
  } finally {
    server.close();
  }
});

test('a promotion answered with 500 still throws', async () => {
  await withIntegrator([500], async (factory) => {
    await assert.rejects(factory.merge([DELIVERED]), /replied 500/);
  });
});

test('a feature check asks for its sandbox with the merge base of its branch, and with none when it has no branch', async () => {
  const factory = new Factory({ coders: new CoderPool([]), ...NO_PEERS }, 'run', () => {});
  const bases: unknown[] = [];
  Object.assign(factory, {
    baseOf: async () => INTEGRATION_HEAD,
    runSandbox: async (_sha: string, _tag: string | undefined, base?: string) => (bases.push(base), READY),
    askJudge: async () => PASS,
  });
  const check = (factory as unknown as { check: (f: string, c: string, s: string, b?: string, branch?: string) => Promise<unknown> }).check.bind(factory);
  await check('greet', 'commit', NEW_SHA, undefined, 'agents/coder-0/greet');
  await check('greet', 'commit', NEW_SHA);
  assert.deepEqual(bases, [INTEGRATION_HEAD, undefined]);
});

test('a delivered feature is checked by its branch name', async () => {
  const factory = new Factory({ coders: new CoderPool(codersOf(['http://localhost:60365'])), ...NO_PEERS }, 'run', () => {});
  const branches: unknown[] = [];
  Object.assign(factory, {
    ask: async () => 'Done.',
    tip: async (branch: string) => (branch === 'integration' ? INTEGRATION_HEAD : NEW_SHA),
    check: async (_feature: string, _commit: string, _sha: string, _brief: string | undefined, branch: string | undefined) => (branches.push(branch), { feedback: 'again' }),
  });
  await factory.deliver('greet', 'Say hello.');
  assert.ok(branches.length > 0);
  assert.deepEqual([...new Set(branches)].map((branch) => String(branch).replace(/^agents\/[^/]+\//, 'agents/<coder>/')), ['agents/<coder>/greet']);
});

test('when the merge base cannot be computed the integration tip stands in and the failure is reported', async () => {
  const events: string[] = [];
  const factory = new Factory({ coders: new CoderPool([]), ...NO_PEERS, codeRepo: '/nonexistent/repo.git' }, 'run', (event) => events.push(event));
  Object.assign(factory, { tip: async (branch: string) => (branch === 'integration' ? INTEGRATION_HEAD : null) });
  const baseOf = (factory as unknown as { baseOf: (f: string, b: string) => Promise<string | undefined> }).baseOf.bind(factory);
  assert.equal(await baseOf('greet', 'agents/coder-0/greet'), INTEGRATION_HEAD);
  assert.deepEqual(events, ['merge base failed']);
});

// A coder whose branch tip is always `tip`, checks answered from `results` in turn.
function rebuildOnceFactory(results: object[], tip = NEW_SHA) {
  const events: { event: string; fields: unknown }[] = [];
  const factory = new Factory({ coders: new CoderPool(codersOf(['http://localhost:60365'])), ...NO_PEERS }, 'run', (event, fields) => events.push({ event, fields }));
  const requests: string[] = [];
  const checked: string[] = [];
  const tags: (string | undefined)[] = [];
  Object.assign(factory, {
    ask: async (_url: string, _id: string, request: string) => (requests.push(request), 'r'),
    tip: async (branch: string) => (branch === 'integration' ? INTEGRATION_HEAD : tip),
    check: async (_feature: string, _commit: string, sha: string, _brief?: string, _branch?: string, tag?: string) => (checked.push(sha), tags.push(tag), results.shift()),
    review: async () => ({}),
  });
  return { factory, events, requests, checked, tags };
}

const SANDBOX_FAILED = (log: string) => ({ feedback: `build log ${log}`, sandboxFailed: true as const });

test('a failed build and no new commit rebuilds the same commit, and a pass delivers it', async () => {
  const { factory, events, checked, tags } = rebuildOnceFactory([SANDBOX_FAILED('one'), { passed: 'Delivered it' }]);
  const delivery = await factory.deliver('greet', 'Say hello.');
  assert.equal(delivery.delivered, true);
  assert.equal(delivery.sha, NEW_SHA);
  assert.deepEqual(checked, [NEW_SHA, NEW_SHA]);
  assert.deepEqual(tags, [undefined, 'rebuild']);
  const rebuild = events.filter(({ event }) => event === 'rebuilding unchanged commit');
  assert.deepEqual(rebuild.map(({ fields }) => fields), [{ feature: 'greet', round: 2, sha: NEW_SHA }]);
});

test('a failed rebuild sends the coder the new build log', async () => {
  const { factory, requests } = rebuildOnceFactory([SANDBOX_FAILED('one'), SANDBOX_FAILED('two'), { passed: 'Delivered it' }]);
  await factory.deliver('greet', 'Say hello.');
  assert.equal(requests.length, 3);
  assert.match(requests[2], /build log two/);
  assert.doesNotMatch(requests[2], /build log one/);
});

test('a commit is rebuilt once: a later round without a commit builds nothing and ends as before', async () => {
  const { factory, checked } = rebuildOnceFactory([SANDBOX_FAILED('one'), SANDBOX_FAILED('two')]);
  const delivery = await factory.deliver('greet', 'Say hello.');
  assert.deepEqual(checked, [NEW_SHA, NEW_SHA]);
  assert.equal(delivery.delivered, false);
  assert.equal(delivery.rounds, 3);
  assert.match(delivery.text, /pushed no new commit/);
});

test('a failed build in the last round is rebuilt too', async () => {
  const { factory, checked } = rebuildOnceFactory([{ feedback: 'judge' }, SANDBOX_FAILED('two'), { passed: 'Delivered it' }]);
  let tips = 0;
  Object.assign(factory, { tip: async (branch: string) => (branch === 'integration' ? INTEGRATION_HEAD : [NEW_SHA, OLD_SHA, OLD_SHA][tips++]) });
  const delivery = await factory.deliver('greet', 'Say hello.');
  assert.deepEqual(checked, [NEW_SHA, OLD_SHA, OLD_SHA]);
  assert.equal(delivery.delivered, true);
  assert.equal(delivery.rounds, 3);
});

test('judge feedback followed by no new commit builds nothing', async () => {
  const { factory, checked } = rebuildOnceFactory([{ feedback: 'judge says no' }]);
  const delivery = await factory.deliver('greet', 'Say hello.');
  assert.deepEqual(checked, [NEW_SHA]);
  assert.match(delivery.text, /pushed no new commit/);
});

test('a branch with no commit since the handout builds nothing', async () => {
  const { factory, checked } = rebuildOnceFactory([SANDBOX_FAILED('one')], INTEGRATION_HEAD);
  await factory.deliver('greet', 'Say hello.');
  assert.deepEqual(checked, []);
});

test('check marks a failed sandbox, and only that, so judge feedback is not rebuilt', async () => {
  const factory = new Factory({ coders: new CoderPool([]), ...NO_PEERS }, 'run', () => {});
  const sandboxes = [{ id: 'sb-2', status: 'failed', phases: { build: 'failed' }, failureLog: 'boom', address: '', expiresAt: 0 }, READY];
  Object.assign(factory, { tip: async () => INTEGRATION_HEAD, runSandbox: async () => sandboxes.shift(), destroy: async () => {}, askJudge: async () => ({ verdict: 'fail', passed: 0, failed: [], unsure: [] }) });
  const check = (factory as unknown as { check: (f: string, c: string, s: string) => Promise<object> }).check.bind(factory);
  assert.ok('sandboxFailed' in (await check('greet', 'commit', NEW_SHA)));
  const judged = await check('greet', 'commit', NEW_SHA);
  assert.ok('feedback' in judged);
  assert.ok(!('sandboxFailed' in judged));
});
