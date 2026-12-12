import assert from 'node:assert/strict';
import { test } from 'node:test';
import { shouldUseAdvisor } from '../advisor.ts';

test('the orchestrator with an advisor model gets the advisor', () => {
  assert.equal(shouldUseAdvisor('orchestrator', 'anthropic/claude-opus-5-5'), true);
});

test('the orchestrator without an advisor model does not', () => {
  assert.equal(shouldUseAdvisor('orchestrator', undefined), false);
  assert.equal(shouldUseAdvisor('orchestrator', ''), false);
});

test('other roles never get the advisor, even with a model set', () => {
  for (const role of ['planner', 'coder', 'reviewer', 'judge']) assert.equal(shouldUseAdvisor(role, 'anthropic/claude-opus-5-5'), false);
});
