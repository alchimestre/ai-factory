import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, test } from 'node:test';
import { meteredCall, serialize } from '../service.ts';

const saved = process.env.ORCHESTRATOR_URL;
afterEach(() => {
  if (saved === undefined) delete process.env.ORCHESTRATOR_URL;
  else process.env.ORCHESTRATOR_URL = saved;
});

// An orchestrator that records each quota request into `events`.
async function orchestrator(events: string[]) {
  const server = createServer((request, response) => {
    request.resume();
    request.on('end', () => {
      events.push(request.url?.startsWith('/quota/wait') ? 'wait' : 'spend');
      response.setHeader('content-type', 'application/json');
      response.end('{}');
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  process.env.ORCHESTRATOR_URL = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return () => server.close();
}

test('a metered call waits for quota before calling the model and records spend after', async () => {
  const events: string[] = [];
  const close = await orchestrator(events);
  try {
    const answer = await meteredCall({ provider: 'p', model: 'm', role: 'test' }, async () => {
      events.push('call');
      return { stopReason: 'stop', usage: undefined };
    });
    assert.equal(answer.stopReason, 'stop');
    assert.deepEqual(events, ['wait', 'call', 'spend']);
  } finally {
    close();
  }
});

test('a metered call whose model call fails rejects and records no spend', async () => {
  const events: string[] = [];
  const close = await orchestrator(events);
  try {
    await assert.rejects(meteredCall({ provider: 'p', model: 'm', role: 'test' }, async () => { throw new Error('provider down'); }), /provider down/);
    assert.deepEqual(events, ['wait']);
  } finally {
    close();
  }
});

test('serialize runs two tasks one at a time, in submission order', async () => {
  const serialized = serialize();
  const events: string[] = [];
  const first = serialized(async () => {
    events.push('first start');
    await new Promise((resolve) => setTimeout(resolve, 50));
    events.push('first end');
  });
  const second = serialized(async () => { events.push('second start'); });
  await Promise.all([first, second]);
  assert.deepEqual(events, ['first start', 'first end', 'second start']);
});

test('serialize starts the next task after a rejected one, and still rejects the failed one', async () => {
  const serialized = serialize();
  const failing = serialized(async () => { throw new Error('boom'); });
  const next = serialized(async () => 'ran');
  await assert.rejects(failing, /boom/);
  assert.equal(await next, 'ran');
});

test('serialize returns what each task resolves to', async () => {
  const serialized = serialize();
  assert.deepEqual(await Promise.all([serialized(async () => 1), serialized(async () => 2)]), [1, 2]);
});
