import assert from 'node:assert/strict';
import { test } from 'node:test';
import { agentSpecs, humanTimeoutOf, sandboxAddressPattern, type FactoryConfig } from '../roles.ts';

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

test('the sandbox address pattern matches the app and the renderer of a sandbox and nothing else', () => {
  const pattern = new RegExp(sandboxAddressPattern('sandboxes'));
  assert.ok(pattern.test('sb-abc-1.sandboxes.svc:8080'));
  assert.ok(pattern.test('sb-abc-1.sandboxes.svc:8090'));
  assert.equal(pattern.test('sb-abc-1.sandboxes.svc:9000'), false);
  assert.equal(pattern.test('evil.example.svc:8090'), false);
  assert.equal(pattern.test('sb-abc-1.other.svc:8090'), false);
});

test('the orchestrator is built with the advisor', () => {
  assert.ok(envNames('orchestrator').includes('ADVISOR_MODEL'));
});

test('a coder pod refuses other coders and is not given CODER_URLS, while the orchestrator still is', () => {
  const coder = specs.find((spec) => spec.role === 'coder');
  assert.deepEqual(coder?.env.find((entry) => entry.name === 'CALLERS'), { name: 'CALLERS', value: 'orchestrator' });
  assert.ok(!envNames('coder').includes('CODER_URLS'));
  assert.ok(envNames('orchestrator').includes('CODER_URLS'));
});

test('the reviewer env has no REVIEW_MODELS', () => {
  assert.ok(!envNames('reviewer').includes('REVIEW_MODELS'));
});

test('humanTimeoutSeconds that is not a non-negative integer is refused naming the value', () => {
  for (const bad of [-1, 1.5, 'abc', '10']) {
    assert.throws(() => agentSpecs({ ...config, humanTimeoutSeconds: bad as number }, { agentUrl: () => '', codeRepo: '', scenariosRepo: '', sandboxAddressPattern: '' }), new RegExp(String(bad).replace('.', '\\.')));
  }
});

test('humanTimeoutOf refuses a bad value with the same message and accepts a valid one', () => {
  assert.throws(() => humanTimeoutOf({ ...config, humanTimeoutSeconds: -1 }), { message: 'humanTimeoutSeconds: unsupported value -1 (expected a non-negative integer)' });
  assert.doesNotThrow(() => humanTimeoutOf({ ...config, humanTimeoutSeconds: 30 }));
  assert.doesNotThrow(() => humanTimeoutOf(config));
});

test('humanTimeoutSeconds 0 and 30 are accepted', () => {
  for (const ok of [0, 30]) assert.doesNotThrow(() => agentSpecs({ ...config, humanTimeoutSeconds: ok }, { agentUrl: () => '', codeRepo: '', scenariosRepo: '', sandboxAddressPattern: '' }));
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

test('no role env has duplicate names, and a provider key shared by the orchestrator and advisor appears once', () => {
  const shared = { ...config, providerKeys: { anthropic: 'ANTHROPIC_OAUTH_TOKEN' } };
  const all = agentSpecs({ ...shared, roles: { ...shared.roles, designer: { model } } }, addresses);
  for (const spec of all) {
    const names = spec.env.map((entry) => entry.name);
    assert.deepEqual(names, [...new Set(names)], spec.role);
  }
  assert.equal(envOf(shared, 'orchestrator').filter((entry) => entry.name === 'ANTHROPIC_OAUTH_TOKEN').length, 1);
});

test('replicas on a role other than coder is refused naming the role', () => {
  assert.throws(() => agentSpecs({ ...config, roles: { ...config.roles, judge: { model, replicas: 3 } } }, addresses), /roles\.judge\.replicas is not supported; only roles\.coder\.replicas is/);
  assert.throws(() => agentSpecs({ ...config, roles: { ...config.roles, designer: { model, replicas: 2 } } }, addresses), /roles\.designer\.replicas/);
});

test('roles.coder.replicas is honored', () => {
  const coder = agentSpecs({ ...config, roles: { ...config.roles, coder: { model, replicas: 3 } } }, addresses).find((spec) => spec.role === 'coder');
  assert.equal(coder?.replicas, 3);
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
