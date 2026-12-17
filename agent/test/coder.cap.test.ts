import assert from 'node:assert/strict';
import { test } from 'node:test';
import { coderExtension } from '../coder.ts';

const names = (coderExtension('coder-0', 'https://repo').tools ?? []).map((tool) => tool.name);

test('the coder has exactly its git and file tools, git_merge among them', () => {
  assert.equal(names.length, 11);
  assert.deepEqual([...names].sort(), [
    'delete_file', 'edit', 'git_checkout', 'git_commit', 'git_merge', 'git_push', 'git_status', 'grep', 'list_files', 'read', 'write',
  ]);
});

test('every git tool of the coder is registered', () => {
  assert.ok(names.includes('git_checkout'));
  assert.ok(names.includes('git_commit'));
  assert.ok(names.includes('git_merge'));
  assert.ok(names.includes('git_push'));
  assert.ok(names.includes('git_status'));
});

test('every file tool of the coder is registered', () => {
  assert.ok(names.includes('list_files'));
  assert.ok(names.includes('grep'));
  assert.ok(names.includes('read'));
  assert.ok(names.includes('write'));
  assert.ok(names.includes('edit'));
  assert.ok(names.includes('delete_file'));
});
