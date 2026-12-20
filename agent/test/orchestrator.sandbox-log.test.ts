import assert from 'node:assert/strict';
import { test } from 'node:test';
import { CoderPool } from '../coder-pool.ts';
import { Factory } from '../orchestrator.ts';

const NO_PEERS = { plannerUrl: '', reviewerUrl: '', integratorUrl: '', judgeUrl: '', launcherUrl: '', codeRepo: '', observer: '', reviewMerge: 'advisory' as const };

async function sandboxEvent(status: string) {
  const events: Array<Record<string, unknown>> = [];
  const factory = new Factory({ coders: new CoderPool([]), ...NO_PEERS }, 'run', (kind: string, fields: object) => {
    if (kind === 'sandbox') events.push(fields as Record<string, unknown>);
  });
  Object.assign(factory, {
    runSandbox: async () => ({ id: 'sb', status, phases: { build: 'failed' }, address: '', failureLog: 'X', expiresAt: 0 }),
    destroy: async () => undefined,
  });
  const withSandbox = (factory as unknown as { withSandbox: (...args: unknown[]) => Promise<unknown> }).withSandbox.bind(factory);
  await withSandbox('sha', undefined, 'greet', async () => undefined, { built: () => undefined });
  return events[0];
}

test('a failed sandbox event carries the failure log exactly', async () => {
  assert.equal((await sandboxEvent('failed')).failureLog, 'X');
});

test('a ready or built sandbox event has no failureLog key', async () => {
  for (const status of ['ready', 'built']) {
    const event = await sandboxEvent(status);
    assert.equal('failureLog' in event, false);
    assert.equal(event.status, status);
  }
});
