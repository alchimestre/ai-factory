import assert from 'node:assert/strict';
import { test } from 'node:test';
import { CoderPool } from '../coder-pool.ts';
import { e2eAfterWave, type E2eState, Factory, type JourneyListing } from '../orchestrator.ts';

const NO_PEERS = { plannerUrl: '', reviewerUrl: '', integratorUrl: '', judgeUrl: '', launcherUrl: '', codeRepo: '', observer: '', reviewMerge: 'advisory' as const };
const HEAD = 'c'.repeat(40);

const LISTING: JourneyListing = {
  journeys: [{ name: 'signup', features: ['a', 'b'] }, { name: 'browse', features: ['b', 'c'] }, { name: 'late', features: ['c', 'd'] }],
  refused: [{ name: 'odd', unknown: ['zzz'] }, { name: 'bare', unknown: [], reason: 'too long' }],
};

function harness(listing: () => Promise<JourneyListing> = async () => LISTING) {
  const state: E2eState = { judged: new Set() };
  const judged: string[] = [];
  let listed = 0;
  const deps = {
    list: () => (listed++, listing()),
    judge: async (journeys: { name: string }[]) => journeys.map(({ name }) => {
      judged.push(name);
      return `- ${name}: pass, 1 passed`;
    }),
  };
  const wave = (n: number, features: string[], integrated: string[], last = false) => e2eAfterWave(state, deps, n, features, integrated, last);
  return { wave, judged, listed: () => listed };
}

test('a middle wave judges only covered journeys naming a feature of that wave, and lists refusals once', async () => {
  const { wave, judged, listed } = harness();
  const text = await wave(1, ['b'], ['a', 'b']);
  assert.deepEqual(judged, ['signup']);
  assert.equal(text, 'Wave 1:\n- odd: refused: names unknown feature zzz\n- bare: refused: names unknown feature too long\n- signup: pass, 1 passed');
  assert.equal(await wave(2, ['c'], ['a', 'b', 'c']), 'Wave 2:\n- browse: pass, 1 passed');
  assert.deepEqual(judged, ['signup', 'browse']);
  assert.equal(listed(), 1);
});

test('the last wave judges what is left and names the first missing feature of the rest', async () => {
  const { wave, judged } = harness();
  await wave(1, ['b'], ['a', 'b']);
  const text = await wave(2, ['c'], ['a', 'b', 'c'], true);
  assert.deepEqual(judged, ['signup', 'browse']);
  assert.equal(text, 'Wave 2:\n- browse: pass, 1 passed\n- late: not run: d not integrated');
});

test('the last wave judges an earlier-skipped covered journey that no wave feature names', async () => {
  const { wave, judged } = harness();
  const text = await wave(1, ['x'], ['a', 'b', 'c', 'd'], true);
  assert.deepEqual(judged, ['signup', 'browse', 'late']);
  assert.match(text, /^Wave 1:\n- odd/);
});

test('a wave with nothing to say returns an empty text', async () => {
  const { wave } = harness(async () => ({ journeys: [{ name: 'signup', features: ['a', 'b'] }], refused: [] }));
  assert.equal(await wave(2, ['q'], ['a']), '');
});

test('a failed journey list becomes one judge-error line and later waves stay quiet', async () => {
  const { wave, judged } = harness(async () => { throw new Error('judge replied 500'); });
  assert.equal(await wave(1, ['a'], ['a']), 'Wave 1:\n- journeys: judge replied 500');
  assert.equal(await wave(2, ['b'], ['a', 'b'], true), '');
  assert.deepEqual(judged, []);
});

test('a journey whose judging rejects becomes an error line', async () => {
  const state: E2eState = { judged: new Set() };
  const deps = { list: async () => LISTING, judge: async (): Promise<string[]> => { throw new Error('boom'); } };
  const text = await e2eAfterWave(state, deps, 2, ['b'], ['a', 'b'], false);
  assert.equal(text, 'Wave 2:\n- signup: boom');
});

function journeyFactory(answer: () => unknown, status = 'ready') {
  const events: { event: string; fields: Record<string, unknown> }[] = [];
  const factory = new Factory({ coders: new CoderPool([]), ...NO_PEERS }, 'run', (event, fields) => events.push({ event, fields: fields as Record<string, unknown> }));
  const calls: { path: string; body: unknown }[] = [];
  const destroyed: string[] = [];
  const tags: (string | undefined)[] = [];
  Object.assign(factory, {
    tip: async (branch: string) => (branch === 'integration' ? HEAD : null),
    runSandbox: async (_sha: string, tag?: string) => {
      tags.push(tag);
      return { id: 'sb', status, phases: {}, address: 'sb:8080', expiresAt: Infinity };
    },
    freshApp: async (sandbox: { id: string }, name: string) => ({ ...sandbox, id: `${sandbox.id}-app-${name}`, address: `sb-app-${name}:8080` }),
    destroy: async (sandbox: { id: string }) => void destroyed.push(sandbox.id),
    call: async (_base: string, path: string, init: RequestInit) => {
      calls.push({ path, body: JSON.parse(String(init.body)) });
      return answer();
    },
  });
  const judge = (names: string[]) => factory.judgeJourneys('run', 1, names.map((name) => ({ name, render: false })));
  return { factory, judge, events, calls, destroyed, tags };
}

test('a journey is judged on a fresh sandbox of the integration tip and reported', async () => {
  const { judge, events, calls, destroyed, tags } = journeyFactory(() => ({ verdict: 'fail', passed: 1, failed: [{ behaviour: 'cart empties', observed: { status: 200, body: '' } }], unsure: [] }));
  assert.deepEqual(await judge(['signup']), ['- signup: fail; failing: cart empties']);
  assert.deepEqual(calls, [{ path: '/verdicts', body: { journey: 'signup', address: 'sb:8080' } }]);
  assert.deepEqual(destroyed, ['sb']);
  assert.deepEqual(tags, ['e2e-1']);
  const judged = events.find((entry) => entry.event === 'journey judged');
  assert.equal(judged?.fields.journey, 'signup');
  assert.equal(judged?.fields.sha, HEAD);
  assert.equal(judged?.fields.run, 'run');
  assert.equal(judged?.fields.verdict, 'fail');
});

test('a verdict carrying run, journey and sha fields cannot overwrite the orchestrator values in the event', async () => {
  const { judge, events } = journeyFactory(() => ({ verdict: 'pass', passed: 1, failed: [], unsure: [], run: 'x', journey: 'y', sha: 'z' }));
  await judge(['signup']);
  const judged = events.find((entry) => entry.event === 'journey judged');
  assert.equal(judged?.fields.run, 'run');
  assert.equal(judged?.fields.journey, 'signup');
  assert.equal(judged?.fields.sha, HEAD);
});

test('a passing verdict reads pass with its count', async () => {
  const { judge } = journeyFactory(() => ({ verdict: 'pass', passed: 3, failed: [], unsure: [] }));
  assert.deepEqual(await judge(['signup']), ['- signup: pass, 3 passed']);
});

test('the journeys of a wave share one build, each judged on its own app, in order', async () => {
  const { judge, calls, destroyed } = journeyFactory(() => ({ verdict: 'pass', passed: 1, failed: [], unsure: [] }));
  assert.deepEqual(await judge(['signup', 'browse', 'late']), ['- signup: pass, 1 passed', '- browse: pass, 1 passed', '- late: pass, 1 passed']);
  const bodies = calls.map(({ body }) => body as { journey: string; address: string });
  assert.deepEqual(Object.fromEntries(bodies.map(({ journey, address }) => [journey, address])), { signup: 'sb:8080', browse: 'sb-app-a1:8080', late: 'sb-app-a2:8080' });
  assert.deepEqual(destroyed, ['sb']);
});

test('a judge error, a failing call and a failed build each become a line without throwing', async () => {
  const verdictError = journeyFactory(() => ({ verdict: 'fail', passed: 0, failed: [], unsure: [], error: 'scenarios unreadable' }));
  assert.deepEqual(await verdictError.judge(['signup']), ['- signup: scenarios unreadable']);
  const thrown = journeyFactory(() => { throw new Error('replied 422: unknown journey'); });
  assert.deepEqual(await thrown.judge(['signup']), ['- signup: replied 422: unknown journey']);
  assert.deepEqual(thrown.destroyed, ['sb']);
  const built = journeyFactory(() => ({}), 'built');
  assert.match((await built.judge(['signup']))[0], /^- signup: the app serves nothing/);
});

test('listing journeys posts the plan features and rejects a malformed answer', async () => {
  const good = journeyFactory(() => LISTING);
  assert.deepEqual(await good.factory.listJourneys(['a', 'b']), LISTING);
  assert.deepEqual(good.calls, [{ path: '/journeys', body: { features: ['a', 'b'] } }]);
  await assert.rejects(journeyFactory(() => ({ journeys: 'no' })).factory.listJourneys([]), /no list of journeys/);
  await assert.rejects(journeyFactory(() => ({ journeys: [], refused: [{ name: 1 }] })).factory.listJourneys([]), /refused/);
});
