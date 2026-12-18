import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parsePlan, planSection } from '../plan.ts';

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

test('planSection returns the shared skeleton body with fenced code exactly as written', () => {
  assert.equal(planSection(PLAN, 'shared skeleton'), SKELETON_BODY);
});

test('planSection is undefined for a plan without the shared skeleton section', () => {
  assert.equal(planSection('## alpha\nBrief', 'shared skeleton'), undefined);
});
