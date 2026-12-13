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

test('parsePages keeps the first 5 distinct paths', () => {
  assert.deepEqual(parsePages('Pages: /a, /b, /a, /c, /d, /e, /f, /g'), ['/a', '/b', '/c', '/d', '/e']);
});
