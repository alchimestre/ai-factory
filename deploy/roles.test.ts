import assert from 'node:assert/strict';
import { test } from 'node:test';
import { agentSpecs, type FactoryConfig } from './roles.ts';

const ROLE = { model: 'p/m' };
const CONFIG: FactoryConfig = {
  name: 'f',
  image: 'i',
  providerKeys: { p: 'P_KEY' },
  sandbox: {},
  roles: { orchestrator: ROLE, planner: ROLE, coder: ROLE, reviewer: ROLE, judge: ROLE },
};
const AT = { agentUrl: () => 'https://a', codeRepo: '', scenariosRepo: '', sandboxAddressPattern: '', noteReviewer: '/reviewer.ts', llmLog: '' };

function envNames(config: FactoryConfig, role: string): string[] {
  return agentSpecs(config, AT).find((spec) => spec.role === role)!.env.map((env) => env.name);
}

test('notes: false gives the integrator no Truthiness reviewer and tells coder and orchestrator to skip notes', () => {
  const off = { ...CONFIG, notes: false };
  assert.ok(!envNames(off, 'integrator').includes('TRUTHINESS_REVIEWER'));
  for (const role of ['integrator', 'coder', 'orchestrator']) assert.ok(envNames(off, role).includes('NOTES'), role);
});

test('notes stay on when the factory file does not mention them', () => {
  assert.ok(envNames(CONFIG, 'integrator').includes('TRUTHINESS_REVIEWER'));
  for (const role of ['integrator', 'coder', 'orchestrator']) assert.ok(!envNames(CONFIG, role).includes('NOTES'), role);
});
