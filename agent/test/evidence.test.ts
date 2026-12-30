import assert from 'node:assert/strict';
import test from 'node:test';
import { blockingViolations, fitEvidence, parseEvidence, screenshotsOf, violationsText } from '../evidence.ts';
import { reviewAll } from '../reviewer.ts';

const violation = { id: 'label', impact: 'critical', help: 'Form elements must have labels', nodes: 3 };
const EVIDENCE = { inspections: [{ path: '/', screenshot: 'AAA', violations: [violation] }, { path: '/settings', screenshot: 'BBB', violations: [] }] };

test('ui and ux calls get the evidence, code and safety calls do not', async () => {
  const calls: Array<{ types: string[]; shown: unknown }> = [];
  const ask = async (types: string[], _content: string, shown?: unknown) => {
    calls.push({ types, shown });
    return { args: { reviews: types.map((type) => ({ type, findings: [] })) } };
  };
  await reviewAll(['code', 'ui', 'safety', 'ux'], ask as never, 'x', EVIDENCE);
  assert.deepEqual(calls.map((call) => [call.types, call.shown !== undefined]).sort(), [[['code', 'safety'], false], [['ui', 'ux'], true]]);
});

test('the violations are listed by path with their impact and node count', () => {
  const text = violationsText(EVIDENCE);
  assert.match(text, /\/: 1 axe-core violations\n  - label \(critical, 3 nodes\): Form elements must have labels/);
  assert.match(text, /\/settings: no accessibility violations/);
});

test('evidence over the limit loses screenshots from the last, and keeps every violation', () => {
  const big = { inspections: ['/a', '/b', '/c'].map((path) => ({ path, screenshot: 'x'.repeat(1_000), violations: [violation] })) };
  const fitted = fitEvidence(big, 0, 2_500 + 4_096 + 400);
  assert.deepEqual(fitted.inspections.map((item) => item.screenshot.length), [1_000, 1_000, 0]);
  assert.deepEqual(fitted.inspections.map((item) => item.violations), big.inspections.map((item) => item.violations));
  assert.equal(big.inspections[2].screenshot.length, 1_000);
  assert.deepEqual(screenshotsOf(fitted).length, 2);
});

test('evidence that fits is unchanged', () => {
  assert.deepEqual(fitEvidence(EVIDENCE, 100, 10 * 1024 * 1024), EVIDENCE);
});

test('evidence must have an inspections list of entries with a path, screenshot and violations', () => {
  assert.deepEqual(parseEvidence(EVIDENCE), EVIDENCE);
  assert.equal(typeof parseEvidence({}), 'string');
  assert.equal(typeof parseEvidence({ inspections: [{ path: '/' }] }), 'string');
  assert.equal(typeof parseEvidence('x'), 'string');
});

test('evidence with no inspections is accepted, blocks nothing and has no screenshots', () => {
  const empty = { inspections: [] };
  assert.deepEqual(parseEvidence(empty), empty);
  assert.deepEqual(blockingViolations(empty), []);
  assert.deepEqual(screenshotsOf(empty), []);
  assert.deepEqual(fitEvidence(empty, 0, 10_000), empty);
  assert.doesNotThrow(() => violationsText(empty));
});
