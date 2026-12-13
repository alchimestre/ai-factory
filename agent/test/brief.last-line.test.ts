import assert from 'node:assert/strict';
import test from 'node:test';
import { parsePages, parseReviews } from '../brief.ts';

test('parseReviews uses the last Reviews line, not an example quoted earlier', () => {
  assert.deepEqual(parseReviews('Example:\nReviews: code, safety\n\nMore text\nReviews: ui, ux'), ['ui', 'ux']);
});

test('parsePages uses the last Pages line, not an example quoted earlier', () => {
  assert.deepEqual(parsePages('Pages: /example\nbody\nPages: /, /settings'), ['/', '/settings']);
});

test('a single Reviews and Pages line parse as before', () => {
  assert.deepEqual(parseReviews('Reviews: safety'), ['safety']);
  assert.deepEqual(parsePages('Pages: /a'), ['/a']);
});

test('no lines give the defaults', () => {
  assert.deepEqual(parseReviews('body'), ['code']);
  assert.deepEqual(parsePages('body'), ['/']);
});

test('an invalid last line does not fall back to an earlier line', () => {
  assert.deepEqual(parseReviews('Reviews: ui\nReviews: foo'), ['code']);
  assert.deepEqual(parsePages('Pages: /a\nPages: nope'), ['/']);
});
