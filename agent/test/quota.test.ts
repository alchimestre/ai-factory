import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

const TOKEN = 'quota-test-token';
process.env.FACTORY_TOKEN = TOKEN;
// service.ts reads FACTORY_TOKEN when loaded, so everything that imports it is loaded after the variable is set.
const { createServer } = await import('../service.ts');
const { parseQuota, Quota, quotaRoute, quotaRoutes } = await import('../quota.ts');

import type { QuotaConfig } from '../quota.ts';

const HOUR = 3_600_000;
const T0 = 1_000_000_000_000;

function ledger(config: QuotaConfig | undefined, clock: { now: number }, path?: string) {
  const events: { event: string; fields: object }[] = [];
  const quota = new Quota(config, path, (event, fields) => events.push({ event, fields }), () => clock.now);
  return { quota, events };
}

test('a provider that reaches its usd limit waits until the spend leaves the window, and another provider does not', () => {
  const clock = { now: T0 };
  const { quota } = ledger({ providers: { anthropic: { usd: 30 } } }, clock);
  quota.spend('anthropic', 20, 0);
  clock.now += HOUR;
  quota.spend('anthropic', 10, 0);
  assert.equal(quota.wait('anthropic'), T0 + 5 * HOUR);
  assert.equal(quota.wait('typesafe'), undefined);
});

test('below the limit a provider may go', () => {
  const clock = { now: T0 };
  const { quota } = ledger({ providers: { anthropic: { usd: 30 } } }, clock);
  quota.spend('anthropic', 29.99, 0);
  assert.equal(quota.wait('anthropic'), undefined);
});

test('a wait at or after resumeAt has none, and just before it still has one', () => {
  const clock = { now: T0 };
  const { quota } = ledger({ providers: { anthropic: { usd: 30 } } }, clock);
  quota.spend('anthropic', 30, 0);
  const resumeAt = quota.wait('anthropic') as number;
  clock.now = resumeAt - 1;
  assert.equal(quota.wait('anthropic'), resumeAt);
  clock.now = resumeAt;
  assert.equal(quota.wait('anthropic'), undefined);
});

test('resumeAt is when enough entries have left, not when the oldest has', () => {
  const clock = { now: T0 };
  const { quota } = ledger({ providers: { anthropic: { usd: 10 } } }, clock);
  quota.spend('anthropic', 1, 0);
  clock.now += HOUR;
  quota.spend('anthropic', 8, 0);
  clock.now += HOUR;
  quota.spend('anthropic', 5, 0);
  // Total 14: dropping the first leaves 13, dropping the second leaves 5.
  assert.equal(quota.wait('anthropic'), T0 + HOUR + 5 * HOUR);
});

test('a tokens limit pauses a provider whose spend is usd 0, over the provider window', () => {
  const clock = { now: T0 };
  const { quota } = ledger({ providers: { typesafe: { tokens: 1000, windowHours: 1 } } }, clock);
  quota.spend('typesafe', 0, 600);
  quota.spend('typesafe', 0, 400);
  assert.equal(quota.wait('typesafe'), T0 + HOUR);
});

test('the factory-wide usd limit pauses every provider, spend of all providers counting', () => {
  const clock = { now: T0 };
  const { quota } = ledger({ usd: 40, providers: { anthropic: { usd: 30 } } }, clock);
  quota.spend('anthropic', 25, 0);
  quota.spend('typesafe', 15, 0);
  assert.equal(quota.wait('typesafe'), T0 + 5 * HOUR);
  assert.equal(quota.wait('anything-else'), T0 + 5 * HOUR);
});

test('with several limits reached the latest resumeAt wins, and the event names the limit', () => {
  const clock = { now: T0 };
  const { quota, events } = ledger({ usd: 10, windowHours: 2, providers: { anthropic: { usd: 5, windowHours: 4 } } }, clock);
  quota.spend('anthropic', 10, 0);
  assert.equal(quota.wait('anthropic'), T0 + 4 * HOUR);
  assert.deepEqual(events, [{ event: 'quota paused', fields: { provider: 'anthropic', limit: 'providers.anthropic.usd', resumeAt: T0 + 4 * HOUR } }]);
});

test('paused and resumed are each reported once per transition', () => {
  const clock = { now: T0 };
  const { quota, events } = ledger({ usd: 10 }, clock);
  quota.wait('a');
  quota.spend('a', 10, 0);
  quota.wait('a');
  quota.wait('a');
  clock.now = T0 + 5 * HOUR;
  quota.wait('a');
  quota.wait('a');
  assert.deepEqual(events.map(({ event, fields }) => [event, (fields as { provider: string }).provider]), [['quota paused', 'a'], ['quota resumed', 'a']]);
  assert.deepEqual(events[0].fields, { provider: 'a', limit: 'usd', resumeAt: T0 + 5 * HOUR });
});

test('without a block or a limit nothing is limited', () => {
  const clock = { now: T0 };
  for (const config of [undefined, {}, { windowHours: 1 }, { providers: { a: {} } }]) {
    const { quota } = ledger(config, clock);
    quota.spend('a', 1e9, 1e9);
    assert.equal(quota.wait('a'), undefined);
  }
});

test('the ledger survives a restart', () => {
  const clock = { now: T0 };
  const path = join(mkdtempSync(join(tmpdir(), 'quota-')), 'quota.json');
  const config = { providers: { anthropic: { usd: 30 } } };
  ledger(config, clock, path).quota.spend('anthropic', 30, 0);
  assert.equal(ledger(config, clock, path).quota.wait('anthropic'), T0 + 5 * HOUR);
});

test('entries older than the largest window are pruned from the saved ledger', () => {
  const clock = { now: T0 };
  const dir = mkdtempSync(join(tmpdir(), 'quota-'));
  const path = join(dir, 'quota.json');
  const { quota } = ledger({ usd: 10 }, clock, path);
  quota.spend('a', 1, 0);
  clock.now += 6 * HOUR;
  quota.spend('a', 2, 0);
  assert.deepEqual((JSON.parse(readFileSync(path, 'utf8')) as { usd: number }[]).map((entry) => entry.usd), [2]);
});

test('an unreadable ledger file starts empty', () => {
  const path = join(mkdtempSync(join(tmpdir(), 'quota-')), 'quota.json');
  writeFileSync(path, '{not json');
  assert.equal(ledger({ usd: 1 }, { now: T0 }, path).quota.wait('a'), undefined);
});

test('parseQuota refuses non-positive numbers, unknown keys and providers outside providerKeys, naming the key', () => {
  const keys = { anthropic: 'A' };
  assert.throws(() => parseQuota({ usd: 0 }, keys), /quota\.usd/);
  assert.throws(() => parseQuota({ windowHours: -1 }, keys), /quota\.windowHours/);
  assert.throws(() => parseQuota({ usd: '5' }, keys), /quota\.usd/);
  assert.throws(() => parseQuota({ bogus: 1 }, keys), /quota\.bogus/);
  assert.throws(() => parseQuota({ providers: { unknown: { usd: 1 } } }, keys), /quota\.providers\.unknown/);
  assert.throws(() => parseQuota({ providers: { anthropic: { usd: 0 } } }, keys), /quota\.providers\.anthropic\.usd/);
  assert.throws(() => parseQuota({ providers: { anthropic: { tokens: -5 } } }, keys), /quota\.providers\.anthropic\.tokens/);
  assert.throws(() => parseQuota({ providers: { anthropic: { cents: 5 } } }, keys), /quota\.providers\.anthropic\.cents/);
  assert.throws(() => parseQuota([], keys), /quota/);
});

test('parseQuota accepts a valid block and none', () => {
  const block = { windowHours: 5, usd: 40, providers: { anthropic: { usd: 30 }, typesafe: { tokens: 2_000_000, windowHours: 1 } } };
  assert.deepEqual(parseQuota(block, { anthropic: 'A', typesafe: 'T' }), block);
  assert.equal(parseQuota(undefined, {}), undefined);
});

const clock = { now: T0 };
const routes = ledger({ providers: { anthropic: { usd: 30 } } }, clock).quota;
const server = createServer(async (request, response) => {
  if (!(await quotaRoute(routes, request, response))) response.writeHead(404).end();
});
await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
test.after(() => {
  server.closeAllConnections();
  server.close();
});

function call(method: string, path: string, body?: string, caller: string | null = 'coder-0'): Promise<Response> {
  const headers: Record<string, string> = caller ? { 'x-factory-caller': caller, 'x-factory-token': TOKEN } : {};
  return fetch(`${url}${path}`, { method, headers, body });
}

test('POST /quota/spend answers 204 for a valid body and GET /quota/wait then answers a resumeAt', async () => {
  const spend = await call('POST', '/quota/spend', JSON.stringify({ provider: 'anthropic', usd: 30, tokens: 5 }));
  assert.equal(spend.status, 204);
  const waiting = await call('GET', '/quota/wait?provider=anthropic');
  assert.equal(waiting.status, 200);
  assert.deepEqual(await waiting.json(), { resumeAt: T0 + 5 * HOUR });
  assert.deepEqual(await (await call('GET', '/quota/wait?provider=typesafe')).json(), {});
});

test('POST /quota/spend answers 400 for a null, non-object, malformed or invalid body', async () => {
  const bodies = ['null', '[]', '5', '{not json', '', '{}', '{"provider":5,"usd":1,"tokens":1}', '{"provider":"a","usd":-1,"tokens":1}', '{"provider":"a","usd":1,"tokens":-1}', '{"provider":"a","usd":"1","tokens":1}', '{"provider":"a","usd":1}', '{"provider":"","usd":1,"tokens":1}'];
  for (const body of bodies) assert.equal((await call('POST', '/quota/spend', body)).status, 400, body);
});

test('GET /quota/wait without a provider answers 400', async () => {
  assert.equal((await call('GET', '/quota/wait')).status, 400);
  assert.equal((await call('GET', '/quota/wait?provider=')).status, 400);
});

test('the quota routes refuse an unauthenticated caller and leave other routes alone', async () => {
  assert.equal((await call('GET', '/quota/wait?provider=a', undefined, null)).status, 401);
  assert.equal((await call('GET', '/elsewhere')).status, 404);
  assert.equal((await call('GET', '/quota/spend')).status, 404);
});

test('quotaRoutes without QUOTA writes no ledger file', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'quota-'));
  const handle = quotaRoutes(undefined, () => undefined, dir, () => T0);
  const own = createServer(async (request, response) => {
    if (!(await handle(request, response))) response.writeHead(404).end();
  });
  await new Promise<void>((resolve) => own.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${(own.address() as AddressInfo).port}`;
  const headers = { 'x-factory-caller': 'coder-0', 'x-factory-token': TOKEN };
  try {
    const spend = await fetch(`${base}/quota/spend`, { method: 'POST', headers, body: JSON.stringify({ provider: 'p', usd: 1, tokens: 0 }) });
    assert.equal(spend.status, 204);
    assert.equal(existsSync(join(dir, 'quota.json')), false);
  } finally {
    own.closeAllConnections();
    own.close();
  }
});

test('quotaRoutes builds the ledger from the QUOTA variable and keeps it in the data directory', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'quota-'));
  const handle = quotaRoutes(JSON.stringify({ usd: 1 }), () => undefined, dir, () => T0);
  const own = createServer(async (request, response) => {
    if (!(await handle(request, response))) response.writeHead(404).end();
  });
  await new Promise<void>((resolve) => own.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${(own.address() as AddressInfo).port}`;
  const headers = { 'x-factory-caller': 'coder-0', 'x-factory-token': TOKEN };
  try {
    await fetch(`${base}/quota/spend`, { method: 'POST', headers, body: JSON.stringify({ provider: 'p', usd: 1, tokens: 0 }) });
    const answer = await fetch(`${base}/quota/wait?provider=p`, { headers });
    assert.deepEqual(await answer.json(), { resumeAt: T0 + 5 * HOUR });
  } finally {
    own.closeAllConnections();
    own.close();
  }
});
