import assert from 'node:assert/strict';
import { test } from 'node:test';
import { agentSpecs, type FactoryConfig, reviewModelsEnv } from '../roles.ts';

const model = 'anthropic/claude-sonnet-5-5:medium';
const config: FactoryConfig = {
  name: 'f',
  image: 'img',
  providerKeys: { anthropic: 'ANTHROPIC_API_KEY' },
  sandbox: {},
  roles: {
    orchestrator: { model },
    planner: { model },
    coder: { model },
    reviewer: { model },
    judge: { model },
    advisor: { model },
  },
};
const specs = agentSpecs(config, { agentUrl: () => '', codeRepo: '', scenariosRepo: '', sandboxAddressPattern: '' });
const envNames = (role: string) => specs.find((spec) => spec.role === role)?.env.map((entry) => entry.name) ?? [];

test('the orchestrator is built with the advisor', () => {
  assert.ok(envNames('orchestrator').includes('ADVISOR_MODEL'));
});

const withTypes = (types: Record<string, { model: string }> | undefined, providerKeys = config.providerKeys): FactoryConfig => ({ ...config, providerKeys, roles: { ...config.roles, reviewer: { model, types } } });

test('the reviewer gets no REVIEW_MODELS without types', () => {
  assert.ok(!envNames('reviewer').includes('REVIEW_MODELS'));
  assert.deepEqual(reviewModelsEnv(withTypes(undefined), undefined), []);
});

test('types become REVIEW_MODELS and add the provider key of each listed model once', () => {
  const keys = { anthropic: 'ANTHROPIC_API_KEY', typesafe: 'TYPESAFE_API_KEY' };
  const env = reviewModelsEnv(withTypes({ safety: { model: 'typesafe/jev-latest' }, ux: { model: 'typesafe/other' } }, keys), { safety: { model: 'typesafe/jev-latest' }, ux: { model: 'typesafe/other' } });
  assert.deepEqual(env, [{ name: 'REVIEW_MODELS', value: '{"safety":"typesafe/jev-latest","ux":"typesafe/other"}' }, { name: 'TYPESAFE_API_KEY', secret: true }]);
});

test('agentSpecs puts REVIEW_MODELS in the reviewer env', () => {
  const configured = withTypes({ safety: { model } });
  const reviewer = agentSpecs(configured, { agentUrl: () => '', codeRepo: '', scenariosRepo: '', sandboxAddressPattern: '' }).find((spec) => spec.role === 'reviewer');
  assert.ok(reviewer?.env.some((entry) => entry.name === 'REVIEW_MODELS'));
});

test('an unknown type or an entry without a model is rejected naming the key', () => {
  assert.throws(() => reviewModelsEnv(config, { bogus: { model } }), /bogus/);
  assert.throws(() => reviewModelsEnv(config, { safety: {} as { model: string } }), /safety/);
});

test('the planner is built without the advisor and keeps its model settings', () => {
  assert.ok(!envNames('planner').includes('ADVISOR_MODEL'));
  assert.ok(envNames('planner').includes('MODEL'));
  assert.ok(envNames('planner').includes('CALLERS'));
});
