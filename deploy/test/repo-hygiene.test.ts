import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { agentSpecs, type FactoryConfig } from '../roles.ts';

const model = 'anthropic/claude-sonnet-5-5:medium';
const everyRole: FactoryConfig = {
  name: 'f',
  image: 'img',
  providerKeys: { anthropic: 'ANTHROPIC_API_KEY' },
  sandbox: {},
  roles: { orchestrator: { model }, planner: { model }, coder: { model }, reviewer: { model }, judge: { model }, advisor: { model }, designer: { model } },
};
const OPTIONAL_ROLES_AND_SERVICES = ['advisor', 'launcher'];

test('architecture.svg names every role the factory can deploy', () => {
  const roles = agentSpecs(everyRole, { agentUrl: () => '', codeRepo: '', scenariosRepo: '', sandboxAddressPattern: '' }).map((spec) => spec.role);
  const labels = [...readFileSync(new URL('../../architecture.svg', import.meta.url), 'utf8').matchAll(/>([^<]+)</g)].map((match) => match[1].toLowerCase());
  const missing = [...roles, ...OPTIONAL_ROLES_AND_SERVICES].filter((role) => !labels.some((label) => label.includes(role)));
  assert.deepEqual(missing, []);
});

test('every test file lives in a test directory', () => {
  const tracked = execFileSync('git', ['ls-files', '*.test.ts'], { encoding: 'utf8' }).split('\n').filter(Boolean);
  assert.deepEqual(tracked.filter((file) => !/(^|\/)test\//.test(file)), []);
});
