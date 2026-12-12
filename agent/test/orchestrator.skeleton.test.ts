import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parsePlan, planSkeleton } from '../plan.ts';

const SKELETON_BODY = '`server.js`:\n```js\nconst a = 1;\n\n  if (a) {\n    ok();\n  }\n## not a heading\n```';
const PLAN = [
  '## alpha',
  'Objective A.',
  '- Shared skeleton: yes',
  'Depends on: none',
  '',
  '## beta',
  'Objective B.',
  '',
  '## Shared skeleton',
  '',
  SKELETON_BODY,
  '',
  '## Assumptions',
  '- none',
].join('\n');

test('parsePlan does not list the shared skeleton as a feature', () => {
  assert.deepEqual([...parsePlan(PLAN).keys()], ['alpha', 'beta']);
});

test('planSkeleton returns the section body with fenced code exactly as written', () => {
  assert.equal(planSkeleton(PLAN), SKELETON_BODY);
});

test('planSkeleton is undefined for a plan without the section', () => {
  assert.equal(planSkeleton('## alpha\nBrief'), undefined);
});
