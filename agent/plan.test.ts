import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parsePlan, planSkeleton } from './plan.ts';

const PLAN = [
  'Intro text that is ignored.',
  '',
  '## alpha',
  '',
  'Objective A.',
  '',
  '## beta  ',
  'Objective B.',
  '',
  '## Assumptions',
  '- one',
  '',
  '## Too large',
  '- big',
].join('\n');

test('parsePlan maps each feature to its trimmed brief and skips assumptions and too-large', () => {
  assert.deepEqual([...parsePlan(PLAN)], [['alpha', 'Objective A.'], ['beta', 'Objective B.']]);
});

test('parsePlan reads a plan without a too-large section the same way', () => {
  const without = PLAN.slice(0, PLAN.indexOf('## Too large'));
  assert.deepEqual([...parsePlan(without)], [['alpha', 'Objective A.'], ['beta', 'Objective B.']]);
});

test('parsePlan keeps a heading line inside a fenced code block in the brief', () => {
  const plan = '## alpha\nText\n```md\n## not a feature\n```\nAfter\n\n## Assumptions\nnone';
  const briefs = parsePlan(plan);
  assert.deepEqual([...briefs.keys()], ['alpha']);
  assert.equal(briefs.get('alpha'), 'Text\n```md\n## not a feature\n```\nAfter');
});

test('parsePlan of text without headings has no features', () => {
  assert.equal(parsePlan('nothing here').size, 0);
});
