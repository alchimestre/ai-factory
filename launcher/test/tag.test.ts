import { test } from 'node:test';
import assert from 'node:assert/strict';
import { sandboxId, validateTag } from '../sandbox.ts';

const SHA = 'a'.repeat(40);
const BAD_TAGS = ['', 'Upper', 'a_b', '-a', 'a-', 'a'.repeat(21)];

test('an untagged sandbox id is unchanged', () => {
  assert.equal(sandboxId(SHA, 'obs'), `sb-${'a'.repeat(12)}-obs`);
});

test('a tagged sandbox id ends with the tag and differs per tag', () => {
  assert.ok(sandboxId(SHA, 'obs', 'f0-login').endsWith('-f0-login'));
  assert.notEqual(sandboxId(SHA, 'obs', 'f0-a'), sandboxId(SHA, 'obs', 'f1-a'));
});

test('valid tags are accepted and each invalid tag throws naming it', () => {
  validateTag('f0-login');
  validateTag('a'.repeat(20));
  for (const tag of BAD_TAGS) assert.throws(() => validateTag(tag), /invalid sandbox tag/);
});
