import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import type { Models } from '@earendil-works/pi-ai';

const FLUSH_WAIT_MS = 1_000;
const LONG_TEXT_CHARS = 60_000;
const received: { kind: string; feature?: string; data: { text: string } }[] = [];
let tuning: object = {};

const server = createServer((request, response) => {
  if (request.url === '/api/tuning') return response.end(JSON.stringify(tuning));
  let body = '';
  request.on('data', (chunk) => { body += chunk; });
  request.on('end', () => {
    received.push(...JSON.parse(body));
    response.end('{}');
  });
});
await new Promise<void>((resolve) => server.listen(0, resolve));
// dashboard.ts reads the URL when it loads, so it is imported after the fake dashboard is up.
process.env.DASHBOARD_URL = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
const { emit, tunedModel } = await import('./dashboard.ts');
after(() => server.close());

const configured = { provider: 'anthropic', modelId: 'configured' };
const models = { getModel: (_provider: string, modelId: string) => (modelId === 'unknown' ? undefined : {}) } as unknown as Models;

test('an event reaches the dashboard with its feature and with long text cut', async () => {
  emit('llm', { text: 'x'.repeat(LONG_TEXT_CHARS) }, 'greet');
  await sleep(FLUSH_WAIT_MS);
  assert.equal(received.length, 1);
  assert.equal(received[0].feature, 'greet');
  assert.match(received[0].data.text, /\[cut at \d+ characters of 60000\]$/);
});

test('a tuned model replaces the configured one only within its provider and when the catalog has it', async () => {
  tuning = { roles: { coder: { model: 'anthropic/tuned:low' } } };
  assert.deepEqual(await tunedModel('coder', configured, models), { provider: 'anthropic', modelId: 'tuned', thinkingLevel: 'low' });
  assert.equal(await tunedModel('planner', configured, models), configured);
  tuning = { roles: { coder: { model: 'openai/tuned' } } };
  assert.equal(await tunedModel('coder', configured, models), configured);
  tuning = { roles: { coder: { model: 'anthropic/unknown' } } };
  assert.equal(await tunedModel('coder', configured, models), configured);
});
