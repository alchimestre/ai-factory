import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parsePages, parseReviews } from '../brief.ts';

test('parseReviews reads the Reviews line in order', () => {
  assert.deepEqual(parseReviews('Scope: M\nReviews: code, safety'), ['code', 'safety']);
});

test('parseReviews ignores case and spaces', () => {
  assert.deepEqual(parseReviews('Reviews:  UX , Code'), ['ux', 'code']);
});

test('parseReviews does not repair unknown names', () => {
  assert.deepEqual(parseReviews('Reviews: ui, bogus'), ['ui', 'bogus']);
});

test('parseReviews defaults to code when there is no line', () => {
  assert.deepEqual(parseReviews('no line'), ['code']);
});

test('parsePages reads the paths', () => {
  assert.deepEqual(parsePages('Pages: /, /settings'), ['/', '/settings']);
});

test('parsePages defaults to the root', () => {
  assert.deepEqual(parsePages('x'), ['/']);
});

test('parsePages does not cap the paths', () => {
  assert.equal(parsePages('Pages: /a, /b, /c, /d, /e, /f').length, 6);
});

test('parseReviews uses the last Reviews line, not an example quoted earlier', () => {
  assert.deepEqual(parseReviews('Example:\nReviews: code, safety\n\nMore text\nReviews: ui, ux'), ['ui', 'ux']);
});

test('parsePages uses the last Pages line, not an example quoted earlier', () => {
  assert.deepEqual(parsePages('Pages: /example\nbody\nPages: /, /settings'), ['/', '/settings']);
});
