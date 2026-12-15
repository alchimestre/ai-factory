import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { CoderPool } from '../coder-pool.ts';
import { Factory } from '../orchestrator.ts';

Object.assign(process.env, { GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' });

const SHA = 'c'.repeat(40);
const NO_PEERS = { plannerUrl: '', reviewerUrl: '', integratorUrl: '', judgeUrl: '', launcherUrl: 'http://launcher', codeRepo: '', observer: '', reviewMerge: 'advisory' as const };
const READY = { id: 'sb-1', status: 'ready', phases: {}, address: 'app', expiresAt: 0 };
const EVIDENCE = { inspections: [{ path: '/', screenshot: 'AAAA', violations: [{ id: 'color-contrast', impact: 'serious', help: 'Contrast', nodes: 2 }] }] };
const PASS = { verdict: 'pass', passed: 1, failed: [], unsure: [] };

function setup(inspection: () => unknown, verdict: object = PASS, address = 'app') {
  const events: Array<{ event: string; fields: Record<string, unknown> }> = [];
  const calls: Array<{ path: string; body: Record<string, unknown> }> = [];
  const factory = new Factory({ coders: new CoderPool([]), ...NO_PEERS }, 'run', (event, fields) => events.push({ event, fields: fields as Record<string, unknown> }));
  Object.assign(factory, {
    tip: async () => 'a'.repeat(40),
    runSandbox: async () => ({ ...READY, address }),
    destroy: async () => {},
    askJudge: async () => verdict,
    call: async (_base: string, path: string, init: RequestInit) => {
      calls.push({ path, body: JSON.parse(String(init.body)) });
      return inspection();
    },
  });
  const check = (brief: string) => (factory as unknown as { check: (f: string, c: string, s: string, b: string) => Promise<{ passed: string; evidence?: unknown }> }).check('greet', 'commit', SHA, brief);
  return { events, calls, check };
}

test('a ui review inspects the brief\'s pages on the live sandbox and keeps the evidence', async () => {
  const { calls, check } = setup(() => EVIDENCE);
  const checked = await check('B\nReviews: code, ui\nPages: /, /settings');
  assert.deepEqual(calls, [{ path: '/sandboxes/sb-1/inspections', body: { paths: ['/', '/settings'] } }]);
  assert.deepEqual(checked.evidence, EVIDENCE);
});

test('code and safety reviews start no inspection', async () => {
  const { calls, check } = setup(() => EVIDENCE);
  const checked = await check('B\nReviews: code, safety');
  assert.deepEqual(calls, []);
  assert.equal('evidence' in checked, false);
});

test('a failed inspection is reported and the check still passes without evidence', async () => {
  const { events, check } = setup(() => { throw new Error('browser down'); });
  const checked = await check('B\nReviews: ux');
  assert.match(checked.passed, /Delivered/);
  assert.equal('evidence' in checked, false);
  assert.match(String(events.find((event) => event.event === 'inspection failed')?.fields.error), /browser down/);
});

const UI_BRIEF = 'B\nReviews: ui';
const NO_SCENARIOS = { verdict: 'pass', passed: 0, failed: [], unsure: [] };

async function serve(handler: Parameters<typeof createServer>[1]) {
  const server = createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { address: `127.0.0.1:${(server.address() as AddressInfo).port}`, close: () => { server.closeAllConnections(); server.close(); } };
}

test('a passing check whose requests were never answered skips the inspection and records no evidence', async () => {
  const { calls, events, check } = setup(() => EVIDENCE, { ...PASS, answered: 0 });
  const checked = await check(UI_BRIEF);
  assert.deepEqual(calls, []);
  assert.equal('evidence' in checked, false);
  assert.equal(events.filter((event) => event.event === 'inspection skipped').length, 1);
});

test('an inspection starts when the app answered at least one request', async () => {
  const { calls, check } = setup(() => EVIDENCE, { ...PASS, answered: 1 });
  const checked = await check(UI_BRIEF);
  assert.equal(calls.length, 1);
  assert.deepEqual(checked.evidence, EVIDENCE);
});

test('with no scenarios, an inspection starts when GET / answers, whatever the status', async () => {
  const app = await serve((_, response) => { response.statusCode = 404; response.end('nope'); });
  try {
    const { calls, check } = setup(() => EVIDENCE, NO_SCENARIOS, app.address);
    await check(UI_BRIEF);
    assert.equal(calls.length, 1);
  } finally {
    app.close();
  }
});

test('with no scenarios, no inspection starts when the connection is refused', async () => {
  const app = await serve(() => {});
  app.close();
  const { calls, check } = setup(() => EVIDENCE, NO_SCENARIOS, app.address);
  const checked = await check(UI_BRIEF);
  assert.deepEqual(calls, []);
  assert.equal('evidence' in checked, false);
});

test('with no scenarios, no inspection starts when GET / does not answer within 5 s', async () => {
  const app = await serve(() => {});
  try {
    const { calls, check } = setup(() => EVIDENCE, NO_SCENARIOS, app.address);
    const checked = await check(UI_BRIEF);
    assert.deepEqual(calls, []);
    assert.equal('evidence' in checked, false);
  } finally {
    app.close();
  }
});

test('the review request carries the evidence', async () => {
  const bodies: Array<Record<string, unknown>> = [];
  const factory = new Factory({ coders: new CoderPool([]), ...NO_PEERS }, 'run', () => {});
  Object.assign(factory, { call: async (_b: string, _p: string, init: RequestInit) => (bodies.push(JSON.parse(String(init.body))), { approved: true, findings: [] }) });
  await (factory as unknown as { review(w: object, s: string, p: string, e: object): Promise<unknown> }).review({ feature: 'greet', brief: 'B\nReviews: ui', scenarioSet: '' }, SHA, 'Passed.', EVIDENCE);
  assert.deepEqual(bodies[0].evidence, EVIDENCE);
});
