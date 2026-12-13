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

const judgeEnv = (floor?: number) => agentSpecs({ ...config, roles: { ...config.roles, judge: { model, confidenceFloor: floor } } }, { agentUrl: () => '', codeRepo: '', scenariosRepo: '', sandboxAddressPattern: '' }).find((spec) => spec.role === 'judge')?.env ?? [];

test('judge confidenceFloor becomes CONFIDENCE_FLOOR', () => {
  assert.deepEqual(judgeEnv(0.8).find((entry) => entry.name === 'CONFIDENCE_FLOOR'), { name: 'CONFIDENCE_FLOOR', value: '0.8' });
});

test('the judge gets no CONFIDENCE_FLOOR without the key', () => {
  assert.ok(!judgeEnv().some((entry) => entry.name === 'CONFIDENCE_FLOOR'));
});

const addresses = { agentUrl: () => '', codeRepo: '', scenariosRepo: '', sandboxAddressPattern: '' };

const envOf = (configured: FactoryConfig, role: string) => agentSpecs(configured, addresses).find((spec) => spec.role === role)?.env ?? [];

test('without review.merge the orchestrator and reviewer get REVIEW_MERGE advisory', () => {
  for (const role of ['orchestrator', 'reviewer']) assert.deepEqual(envOf(config, role).filter((entry) => entry.name === 'REVIEW_MERGE'), [{ name: 'REVIEW_MERGE', value: 'advisory' }]);
  assert.ok(!envNames('reviewer').includes('REVIEW_JUDGE_MODEL'));
});

test('review.merge advisory is kept', () => {
  assert.deepEqual(envOf({ ...config, review: { merge: 'advisory' } }, 'orchestrator').filter((entry) => entry.name === 'REVIEW_MERGE'), [{ name: 'REVIEW_MERGE', value: 'advisory' }]);
});

test('review.merge rule is refused naming the value', () => {
  assert.throws(() => agentSpecs({ ...config, review: { merge: 'rule' } }, addresses), /unsupported value "rule"/);
});

test('review.merge and review.judgeModel reach the reviewer, and the merge mode the orchestrator', () => {
  const configured: FactoryConfig = { ...config, providerKeys: { anthropic: 'ANTHROPIC_API_KEY', typesafe: 'TYPESAFE_API_KEY' }, review: { merge: 'judge', judgeModel: 'typesafe/jev-latest' } };
  assert.deepEqual(envOf(configured, 'orchestrator').filter((entry) => entry.name === 'REVIEW_MERGE'), [{ name: 'REVIEW_MERGE', value: 'judge' }]);
  const reviewer = envOf(configured, 'reviewer');
  assert.ok(reviewer.some((entry) => entry.name === 'REVIEW_MERGE' && 'value' in entry && entry.value === 'judge'));
  assert.ok(reviewer.some((entry) => entry.name === 'REVIEW_JUDGE_MODEL' && 'value' in entry && entry.value === 'typesafe/jev-latest'));
  assert.ok(reviewer.some((entry) => entry.name === 'TYPESAFE_API_KEY'));
});

test('humanTimeoutSeconds reaches the orchestrator as HUMAN_TIMEOUT_SECONDS, and is absent without the key', () => {
  assert.deepEqual(envOf({ ...config, humanTimeoutSeconds: 0 }, 'orchestrator').filter((entry) => entry.name === 'HUMAN_TIMEOUT_SECONDS'), [{ name: 'HUMAN_TIMEOUT_SECONDS', value: '0' }]);
  assert.ok(!envOf(config, 'orchestrator').some((entry) => entry.name === 'HUMAN_TIMEOUT_SECONDS'));
});

test('an unknown review.merge is rejected naming the value', () => {
  assert.throws(() => agentSpecs({ ...config, review: { merge: 'foo' } }, addresses), /foo/);
});

test('a factory without roles.designer has no designer role', () => {
  assert.ok(!specs.some((spec) => spec.role === 'designer'));
});

test('the planner gets DESIGNER_URL only when roles.designer exists', () => {
  const planner = (configured: FactoryConfig) => agentSpecs(configured, { ...addresses, agentUrl: (role) => `https://${role}` }).find((spec) => spec.role === 'planner');
  assert.ok(!planner(config)?.env.some((entry) => entry.name === 'DESIGNER_URL'));
  const withDesigner = planner({ ...config, roles: { ...config.roles, designer: { model } } });
  assert.deepEqual(withDesigner?.env.find((entry) => entry.name === 'DESIGNER_URL'), { name: 'DESIGNER_URL', value: 'https://designer' });
});

test('a factory with roles.designer has a designer role that only the planner may call', () => {
  const designer = agentSpecs({ ...config, roles: { ...config.roles, designer: { model } } }, addresses).find((spec) => spec.role === 'designer');
  assert.equal(designer?.script, 'agent/designer.ts');
  assert.deepEqual(designer?.env.find((entry) => entry.name === 'CALLERS'), { name: 'CALLERS', value: 'planner' });
  assert.ok(designer?.env.some((entry) => entry.name === 'MODEL'));
});

test('the planner is built without the advisor and keeps its model settings', () => {
  assert.ok(!envNames('planner').includes('ADVISOR_MODEL'));
  assert.ok(envNames('planner').includes('MODEL'));
  assert.ok(envNames('planner').includes('CALLERS'));
});
