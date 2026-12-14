import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parsePages, parseReviews } from '../brief.ts';

test('parseReviews reads the Reviews line in order', () => {
  assert.deepEqual(parseReviews('Scope: M\nReviews: code, safety'), ['code', 'safety']);
});

test('parseReviews drops unknown names and duplicates and ignores case', () => {
  assert.deepEqual(parseReviews('Reviews: ui, bogus, ui'), ['ui']);
  assert.deepEqual(parseReviews('Reviews:  UX , Code'), ['ux', 'code']);
});

test('parseReviews defaults to code', () => {
  assert.deepEqual(parseReviews('no line'), ['code']);
  assert.deepEqual(parseReviews('Reviews: foo'), ['code']);
});

test('parsePages reads valid paths', () => {
  assert.deepEqual(parsePages('Pages: /, /settings'), ['/', '/settings']);
});

test('parsePages defaults to the root', () => {
  assert.deepEqual(parsePages('x'), ['/']);
  assert.deepEqual(parsePages('Pages: settings'), ['/']);
});

test('parseReviews uses the last Reviews line, not an example quoted earlier', () => {
  assert.deepEqual(parseReviews('Example:\nReviews: code, safety\n\nMore text\nReviews: ui, ux'), ['ui', 'ux']);
});

test('parsePages uses the last Pages line, not an example quoted earlier', () => {
  assert.deepEqual(parsePages('Pages: /example\nbody\nPages: /, /settings'), ['/', '/settings']);
});

test('an invalid last line does not fall back to an earlier line', () => {
  assert.deepEqual(parseReviews('Reviews: ui\nReviews: foo'), ['code']);
  assert.deepEqual(parsePages('Pages: /a\nPages: nope'), ['/']);
});

test('parsePages keeps the first 5 distinct paths', () => {
  assert.deepEqual(parsePages('Pages: /a, /b, /a, /c, /d, /e, /f, /g'), ['/a', '/b', '/c', '/d', '/e']);
});
