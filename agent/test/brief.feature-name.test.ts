import assert from 'node:assert/strict';
import { test } from 'node:test';
import { renderBrief } from '../brief.ts';
import { FEATURE_PATTERN } from '../coder.ts';

const MAX_FEATURE_NAME_LENGTH = 63;
const fields = {
  feature: 'greet', objective: 'Greets.', interface: 'none', acceptance: ['works'],
  boundaries: 'none', projectFacts: [], dependsOn: [], scope: 'S', reviews: ['code'], sharedSkeleton: false,
};
const refusal = (result: object) => ('error' in result ? String(result.error) : '');

test('a feature starting with a dash is refused naming the shared pattern', () => {
  assert.ok(refusal(renderBrief({ ...fields, feature: '-x' })).includes(FEATURE_PATTERN.source));
});

test('a feature of 63 characters is accepted and of 64 is refused', () => {
  assert.ok('brief' in renderBrief({ ...fields, feature: 'a'.repeat(MAX_FEATURE_NAME_LENGTH) }));
  assert.ok(refusal(renderBrief({ ...fields, feature: 'a'.repeat(MAX_FEATURE_NAME_LENGTH + 1) })).includes(FEATURE_PATTERN.source));
});

test('a dependsOn entry starting with a dash or of 64 characters is refused', () => {
  for (const name of ['-x', 'a'.repeat(MAX_FEATURE_NAME_LENGTH + 1)]) {
    assert.ok(refusal(renderBrief({ ...fields, dependsOn: [name] })).includes(FEATURE_PATTERN.source), name);
  }
});

test('a dependsOn entry of 63 characters is accepted', () => {
  assert.ok('brief' in renderBrief({ ...fields, dependsOn: ['a'.repeat(MAX_FEATURE_NAME_LENGTH)] }));
});
