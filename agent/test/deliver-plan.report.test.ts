import assert from 'node:assert/strict';
import { test } from 'node:test';
import { outcomeReport, waveDepths, type OutcomeParts } from '../deliver-plan.ts';

const parts: OutcomeParts = {
  outcomes: ['a: Delivered a', 'b: not started: a dependency was not delivered.'],
  delivered: ['a: agents/coder-0/a abc'],
  blocked: ['b: blocked by a'],
  endToEnd: ['wave one ok'],
  finalIntegration: 'merged',
  assumptions: 'none',
  tooLarge: 'none',
  report: ['a: delivered; on integration: yes', 'b: blocked; on integration: no'],
};

test('a chain a, b, c has depths 0, 1, 2', () => {
  const depths = waveDepths([
    { feature: 'a', dependsOn: [] },
    { feature: 'b', dependsOn: ['a'] },
    { feature: 'c', dependsOn: ['b'] },
  ]);
  assert.deepEqual([...depths], [['a', 0], ['b', 1], ['c', 2]]);
});

test('independent features share depth 0', () => {
  const depths = waveDepths([{ feature: 'a', dependsOn: [] }, { feature: 'b', dependsOn: [] }]);
  assert.deepEqual([...depths], [['a', 0], ['b', 0]]);
});

test('a feature takes the depth of its deepest dependency plus one', () => {
  const depths = waveDepths([
    { feature: 'a', dependsOn: [] },
    { feature: 'b', dependsOn: ['a'] },
    { feature: 'c', dependsOn: ['a', 'b'] },
  ]);
  assert.equal(depths.get('c'), 2);
});

test('a dependency outside the list is ignored', () => {
  assert.equal(waveDepths([{ feature: 'a', dependsOn: ['ghost'] }]).get('a'), 0);
});

test('features in a cycle, and those needing one, have no depth', () => {
  const depths = waveDepths([
    { feature: 'a', dependsOn: ['b'] },
    { feature: 'b', dependsOn: ['a'] },
    { feature: 'c', dependsOn: ['a'] },
    { feature: 'd', dependsOn: [] },
  ]);
  assert.deepEqual([...depths], [['d', 0]]);
});

test('the report lists every section in order', () => {
  assert.equal(outcomeReport(parts), [
    'Outcomes:\na: Delivered a\n\nb: not started: a dependency was not delivered.',
    'Delivered (branch and commit):\na: agents/coder-0/a abc',
    'Blocked:\nb: blocked by a',
    'End-to-end:\nwave one ok',
    'Final integration:\nmerged',
    'Assumptions:\nnone',
    'Too large:\nnone',
    'Report:\na: delivered; on integration: yes\nb: blocked; on integration: no',
  ].join('\n\n'));
});

test('empty sections read as none, and an empty plan names no feature', () => {
  const text = outcomeReport({ ...parts, outcomes: [], delivered: [], blocked: [], endToEnd: [], report: [] });
  assert.match(text, /^Outcomes:\nThe plan names no feature\.\n\nDelivered \(branch and commit\):\nnone\n\nBlocked:\nnone\n\nEnd-to-end:\nnone/);
  assert.match(text, /Report:\nnone$/);
});

test('a planner error adds exactly one line naming it', () => {
  const plain = outcomeReport(parts);
  const withError = outcomeReport(parts, 'quota exhausted');
  assert.equal(withError, `${plain}\n\nplanner failed: quota exhausted`);
});

test('a skeleton failure opens the report', () => {
  const text = outcomeReport({ ...parts, skeletonFailure: 'push refused' });
  assert.ok(text.startsWith('Shared skeleton: not put on integration, no feature started: push refused\n\nOutcomes:'));
});
