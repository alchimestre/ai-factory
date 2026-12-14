import assert from 'node:assert/strict';
import { test } from 'node:test';
import { applyLine, dropCallsFrom, type FactoryActivity } from '../state.ts';

const TIME = '2026-01-01T00:00:00.000Z';
const line = (fields: object) => JSON.stringify({ time: TIME, ...fields });
const empty = (): FactoryActivity => ({ calls: [], activity: {}, features: [] });

test('a call is open from its calling line to its called line', () => {
  const factory = empty();
  applyLine(factory, 'orchestrator-0', line({ component: 'orchestrator', event: 'calling', id: 'a', to: 'coder-1', what: 'greet' }));
  applyLine(factory, 'orchestrator-0', line({ component: 'orchestrator', event: 'calling', id: 'b', to: 'judge-0', what: 'verdicts' }));
  assert.deepEqual(factory.calls.map((call) => `${call.from}>${call.to} ${call.what}`), ['orchestrator-0>coder-1 greet', 'orchestrator-0>judge-0 verdicts']);
  applyLine(factory, 'orchestrator-0', line({ component: 'orchestrator', event: 'called', id: 'a' }));
  assert.deepEqual(factory.calls.map((call) => call.id), ['b']);
});

test('a restarted pod loses its open calls, other pods keep theirs', () => {
  const factory = empty();
  applyLine(factory, 'orchestrator-0', line({ event: 'calling', id: 'a', to: 'coder-0' }));
  applyLine(factory, 'coder-0', line({ event: 'calling', id: 'b', to: 'coder-1' }));
  dropCallsFrom(factory, 'orchestrator-0');
  assert.deepEqual(factory.calls.map((call) => call.id), ['b']);
});

test('a process that logs started again loses the calls its last run left open', () => {
  const factory = empty();
  applyLine(factory, 'orchestrator-0', line({ event: 'calling', id: 'a', to: 'reviewer-0', what: 'reviews' }));
  applyLine(factory, 'orchestrator-0', line({ event: 'started' }));
  assert.deepEqual(factory.calls, []);
});

test('lines flash the connection they show', () => {
  const factory = empty();
  assert.deepEqual(applyLine(factory, 'judge-0', line({ component: 'judge', event: 'verdict', caller: 'orchestrator-0', feature: 'greet' })), { pod: 'judge-0', from: 'orchestrator-0', to: 'judge-0' });
  assert.deepEqual(applyLine(factory, 'coder-0', line({ component: 'tool', event: 'call', tool: 'git_push' })), { pod: 'coder-0', from: 'coder-0', to: 'forgejo-0' });
  assert.deepEqual(applyLine(factory, 'coder-0', line({ component: 'tool', event: 'call', tool: 'edit' })), { pod: 'coder-0' });
  assert.deepEqual(applyLine(factory, 'orchestrator-0', line({ component: 'llm', event: 'call', role: 'advisor', model: 'other' })), { pod: 'orchestrator-0', from: 'orchestrator-0', to: 'advisor' });
  assert.equal(factory.activity['judge-0'].text, 'verdict greet');
});

test('a pod shows its own model, not the advisor model it consulted', () => {
  const factory = empty();
  applyLine(factory, 'orchestrator-0', line({ component: 'llm', event: 'call', role: 'orchestrator', model: 'opus' }));
  applyLine(factory, 'orchestrator-0', line({ component: 'llm', event: 'call', role: 'advisor', model: 'other' }));
  assert.equal(factory.activity['orchestrator-0'].model, 'opus');
});

test('output that is not a JSON log line is ignored', () => {
  const factory = empty();
  assert.equal(applyLine(factory, 'coder-0', 'Error: boom\n    at file.ts:1'), undefined);
  assert.equal(applyLine(factory, 'coder-0', '"text"'), undefined);
  assert.deepEqual(factory, empty());
});

test('a feature settled again replaces its outcome, and a new run starts an empty list', () => {
  const factory = empty();
  const settled = (run: string, feature: string, passed: boolean) => line({ component: 'orchestrator', event: 'feature settled', run, feature, passed, text: `${feature} ${passed}` });
  applyLine(factory, 'orchestrator-0', settled('r1', 'alpha', false));
  applyLine(factory, 'orchestrator-0', settled('r1', 'beta', true));
  applyLine(factory, 'orchestrator-0', settled('r1', 'alpha', true));
  assert.deepEqual(factory.features.map((outcome) => `${outcome.feature} ${outcome.passed}`), ['beta true', 'alpha true']);
  applyLine(factory, 'orchestrator-0', settled('r2', 'gamma', false));
  assert.deepEqual(factory.features.map((outcome) => outcome.text), ['gamma false']);
});
