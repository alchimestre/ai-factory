import assert from 'node:assert/strict';
import { test } from 'node:test';
import { agentSpecs, type FactoryConfig } from '../roles.ts';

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

test('the planner is built without the advisor and keeps its model settings', () => {
  assert.ok(!envNames('planner').includes('ADVISOR_MODEL'));
  assert.ok(envNames('planner').includes('MODEL'));
  assert.ok(envNames('planner').includes('CALLERS'));
});
