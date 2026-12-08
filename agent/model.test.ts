import assert from 'node:assert/strict';
import { test } from 'node:test';
import { contextCapTokens, parseModelSpec } from './model.ts';

test('a thinking suffix becomes the thinking level', () => {
  assert.deepEqual(parseModelSpec('anthropic/claude-opus-5-5:medium'), { provider: 'anthropic', modelId: 'claude-opus-5-5', thinkingLevel: 'medium' });
});

test('a colon that is not a thinking level stays in the model id', () => {
  assert.deepEqual(parseModelSpec('gpu/unsloth/Qwen4-35B-A3B-GGUF:UD-Q4_K_XL'), { provider: 'gpu', modelId: 'unsloth/Qwen4-35B-A3B-GGUF:UD-Q4_K_XL' });
  assert.deepEqual(parseModelSpec('typesafe/jev-latest'), { provider: 'typesafe', modelId: 'jev-latest' });
});

test('a spec without a provider is refused', () => {
  assert.throws(() => parseModelSpec('claude-opus-5-5'), /provider\/model/);
});

test('context is capped at 262144 tokens, at the configured size when set, and at a smaller window', () => {
  const millionTokens = 1_000_000;
  assert.equal(contextCapTokens(undefined, millionTokens), 262_144);
  assert.equal(contextCapTokens(100_000, millionTokens), 100_000);
  assert.equal(contextCapTokens(undefined, 200_000), 200_000);
});
