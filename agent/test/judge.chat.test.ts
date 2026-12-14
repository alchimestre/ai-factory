import assert from 'node:assert/strict';
import { test } from 'node:test';
import { chatVerdict } from '../judge.ts';

const CHAT = { chat: { api: 'x', provider: 'p', id: 'm' } } as unknown as Parameters<typeof chatVerdict>[0];
const USAGE = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };

function stub(content: unknown[], stopReason = 'stop') {
  const seen: { tools?: { name: string }[]; systemPrompt?: string }[] = [];
  const complete = (async (_model: unknown, context: { tools?: { name: string }[]; systemPrompt?: string }) => {
    seen.push(context);
    return { role: 'assistant', content, stopReason, usage: USAGE };
  }) as unknown as Parameters<typeof chatVerdict>[2];
  return { complete, seen };
}
const call = (args: unknown, name = 'verdict') => ({ type: 'toolCall', id: '1', name, arguments: args });

test('a verdict call with shows yes is a pass', async () => {
  assert.deepEqual(await chatVerdict(CHAT, {}, stub([call({ shows: 'yes' })], 'toolUse').complete), { outcome: 'pass' });
});

test('a verdict call with shows no is a fail', async () => {
  assert.deepEqual(await chatVerdict(CHAT, {}, stub([call({ shows: 'no' })], 'toolUse').complete), { outcome: 'fail' });
});

test('text that says Yes or No is unsure', async () => {
  for (const text of ['Yes', 'No']) {
    assert.deepEqual(await chatVerdict(CHAT, {}, stub([{ type: 'text', text }]).complete), { outcome: 'unsure' });
  }
});

test('a verdict call with a missing or invalid shows is unsure', async () => {
  for (const args of [{}, { shows: 'maybe' }, { shows: true }, null]) {
    assert.deepEqual(await chatVerdict(CHAT, {}, stub([call(args)], 'toolUse').complete), { outcome: 'unsure' });
  }
});

test('a call to another tool is unsure', async () => {
  assert.deepEqual(await chatVerdict(CHAT, {}, stub([call({ shows: 'yes' }, 'other')], 'toolUse').complete), { outcome: 'unsure' });
});

test('the model is offered only the verdict tool', async () => {
  const { complete, seen } = stub([call({ shows: 'yes' })], 'toolUse');
  await chatVerdict(CHAT, {}, complete);
  assert.deepEqual(seen[0].tools?.map((tool) => tool.name), ['verdict']);
  assert.doesNotMatch(seen[0].systemPrompt ?? '', /only Yes or No/);
});

test('a failed model call throws, so the caller retries it', async () => {
  for (const stopReason of ['error', 'aborted']) {
    await assert.rejects(chatVerdict(CHAT, {}, stub([], stopReason).complete), /classifier/);
  }
});
