import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, test } from 'node:test';
import { askModel } from '../advisor.ts';
import { reportSpend, resetQuotaLog, spendOf, waitForQuota } from '../quota-client.ts';

const saved = process.env.ORCHESTRATOR_URL;
afterEach(() => {
  if (saved === undefined) delete process.env.ORCHESTRATOR_URL;
  else process.env.ORCHESTRATOR_URL = saved;
  resetQuotaLog();
});

async function stub(waits: Array<number | undefined>) {
  const seen: Array<{ method?: string; url?: string; body: string; at: number }> = [];
  const server = createServer((request, response) => {
    let body = '';
    request.on('data', (chunk) => { body += chunk; });
    request.on('end', () => {
      seen.push({ method: request.method, url: request.url, body, at: Date.now() });
      if (request.url?.startsWith('/quota/wait')) {
        response.setHeader('content-type', 'application/json');
        response.end(JSON.stringify({ resumeAt: waits.shift() }));
      } else {
        response.statusCode = 204;
        response.end();
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  process.env.ORCHESTRATOR_URL = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return { seen, close: () => server.close() };
}

test('a request waits until resumeAt, then asks again and goes', async () => {
  const resumeAt = Date.now() + 300;
  const orchestrator = await stub([resumeAt, undefined]);
  try {
    await waitForQuota('a/b');
    assert.ok(Date.now() >= resumeAt);
    assert.equal(orchestrator.seen.length, 2);
    assert.equal(orchestrator.seen[0]?.url, '/quota/wait?provider=a%2Fb');
  } finally {
    orchestrator.close();
  }
});

test('spend reaches the orchestrator as provider, usd and tokens', async () => {
  const orchestrator = await stub([]);
  try {
    await reportSpend('p', spendOf({ input: 3, output: 4, cacheRead: 100, cacheWrite: 100, cost: { total: 0.5 } } as never));
    assert.equal(orchestrator.seen[0]?.method, 'POST');
    assert.equal(orchestrator.seen[0]?.url, '/quota/spend');
    assert.deepEqual(JSON.parse(orchestrator.seen[0]?.body ?? ''), { provider: 'p', usd: 0.5, tokens: 7 });
  } finally {
    orchestrator.close();
  }
});

test('a one-shot model call waits before and reports spend after', async () => {
  const orchestrator = await stub([undefined]);
  try {
    const models = {
      getModel: () => ({ id: 'm' }),
      completeSimple: async () => ({ content: [{ type: 'text', text: 'hi' }], stopReason: 'stop', usage: { input: 1, output: 2, cost: { total: 0.25 } } }),
    } as never;
    await askModel(models, { provider: 'prov', modelId: 'm', thinkingLevel: 'off' } as never, 'x', 'y', 'role');
    assert.deepEqual(orchestrator.seen.map((call) => call.url), ['/quota/wait?provider=prov', '/quota/spend']);
    assert.deepEqual(JSON.parse(orchestrator.seen[1]?.body ?? ''), { provider: 'prov', usd: 0.25, tokens: 3 });
  } finally {
    orchestrator.close();
  }
});

test('an unreachable orchestrator lets the request go and logs once', async () => {
  process.env.ORCHESTRATOR_URL = 'http://127.0.0.1:1';
  const lines: string[] = [];
  const write = process.stdout.write;
  process.stdout.write = ((chunk: string | Uint8Array) => { lines.push(String(chunk)); return true; }) as typeof process.stdout.write;
  try {
    await waitForQuota('p');
    await reportSpend('p', { usd: 1, tokens: 1 });
    await waitForQuota('p');
  } finally {
    process.stdout.write = write;
  }
  assert.equal(lines.filter((line) => line.includes('"event":"unavailable"')).length, 1);
});

test('without ORCHESTRATOR_URL no HTTP call is made', async () => {
  delete process.env.ORCHESTRATOR_URL;
  const realFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = (async () => { calls += 1; return new Response(); }) as typeof fetch;
  try {
    await waitForQuota('p');
    await reportSpend('p', { usd: 1, tokens: 1 });
  } finally {
    globalThis.fetch = realFetch;
  }
  assert.equal(calls, 0);
});
