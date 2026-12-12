import assert from 'node:assert/strict';
import { test } from 'node:test';
import { contextCapTokens, factoryModels, parseModelSpec } from '../model.ts';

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

test('a factory provider serves its models at its base URL with the key from its env var and its headers', async () => {
  const provider = { id: 'qwen', baseUrl: 'http://llama:8090/v1', apiKeyEnv: 'TEST_QWEN_KEY', headers: { 'X-Caller-Namespace': 'agents' }, models: [{ id: 'org/qwen:Q4', contextWindow: 131072, maxTokens: 32768 }] };
  process.env.TEST_QWEN_KEY = 'secret';
  const models = factoryModels(JSON.stringify([provider]));
  const spec = parseModelSpec('qwen/org/qwen:Q4:high');
  const model = models.getModel(spec.provider, spec.modelId);
  assert.equal(model?.baseUrl, 'http://llama:8090/v1');
  const auth = (await models.getAuth(model!))?.auth;
  assert.equal(auth?.apiKey, 'secret');
  assert.equal(auth?.headers?.['X-Caller-Namespace'], 'agents');
  assert.ok(models.getModel('anthropic', 'claude-opus-5-5'));
});
