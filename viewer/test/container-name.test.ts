import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseContainerName } from '../server.ts';

test('a fetch, build or run container name gives its sandbox id and phase', () => {
  assert.deepEqual(parseContainerName('abc-fetch'), { id: 'abc', phase: 'fetch' });
  assert.deepEqual(parseContainerName('abc-build'), { id: 'abc', phase: 'build' });
  assert.deepEqual(parseContainerName('abc-run'), { id: 'abc', phase: 'run' });
});

test('an id with hyphens keeps them', () => {
  assert.deepEqual(parseContainerName('my-feat-run'), { id: 'my-feat', phase: 'run' });
});

test('browser containers, work volumes and bare names are not sandboxes', () => {
  assert.equal(parseContainerName('abc-inspect-1a2b3c4d'), undefined);
  assert.equal(parseContainerName('abc-work'), undefined);
  assert.equal(parseContainerName('abc'), undefined);
});
