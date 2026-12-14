import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { COST_DECIMALS, mean, median, PERCENT, readJsonl, upperMedian } from '../stats.ts';

test('constants keep their values', () => {
  assert.equal(PERCENT, 100);
  assert.equal(COST_DECIMALS, 3);
});

test('mean of an empty array is NaN', () => {
  assert.ok(Number.isNaN(mean([])));
});

test('mean of one, two and three values', () => {
  assert.equal(mean([4]), 4);
  assert.equal(mean([1, 2]), 1.5);
  assert.equal(mean([1, 2, 6]), 3);
});

test('median of an empty array is NaN', () => {
  assert.ok(Number.isNaN(median([])));
});

test('median of one element is that element', () => {
  assert.equal(median([7]), 7);
});

test('median of an odd count is the middle value of the sorted values', () => {
  assert.equal(median([9, 1, 5]), 5);
});

test('median of an even count averages the two middle values', () => {
  assert.equal(median([4, 1, 3, 2]), 2.5);
});

test('upperMedian keeps the old score.ts result: empty, one, odd and even counts', () => {
  assert.equal(upperMedian([]), undefined);
  assert.equal(upperMedian([7]), 7);
  assert.equal(upperMedian([9, 1, 5]), 5);
  assert.equal(upperMedian([4, 1, 3, 2]), 3);
  assert.equal(upperMedian([10, 30]), 30);
});

test('readJsonl throws on a missing file', () => {
  assert.throws(() => readJsonl(join(tmpdir(), 'no-such-file.jsonl')), { code: 'ENOENT' });
});

test('readJsonl skips blank lines', () => {
  const file = join(mkdtempSync(join(tmpdir(), 'stats-')), 'a.jsonl');
  writeFileSync(file, '{"a":1}\n\n{"a":2}\n');
  assert.deepEqual(readJsonl(file), [{ a: 1 }, { a: 2 }]);
});

test('readJsonl throws on a malformed line', () => {
  const file = join(mkdtempSync(join(tmpdir(), 'stats-')), 'a.jsonl');
  writeFileSync(file, '{"a":1}\n{oops\n');
  assert.throws(() => readJsonl(file), SyntaxError);
});
