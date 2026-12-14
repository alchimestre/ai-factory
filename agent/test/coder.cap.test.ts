import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { capAnswer } from '../coder.ts';

const lines = (n: number) => Array.from({ length: n }, (_, i) => `line ${i + 1}`);

test('a 20-line answer is cut to 15 lines plus a note', () => {
  const result = capAnswer(lines(20).join('\n')).split('\n');
  assert.equal(result.length, 16);
  assert.deepEqual(result.slice(0, 15), lines(15));
  assert.equal(result[15], '[answer cut at 15 lines]');
});

test('a 15-line answer comes back unchanged', () => {
  const text = lines(15).join('\n');
  assert.equal(capAnswer(text), text);
});

test('a short answer and an empty answer come back unchanged', () => {
  assert.equal(capAnswer('one\ntwo'), 'one\ntwo');
  assert.equal(capAnswer(''), '');
});

test('the peer prompt no longer asks for fifteen lines', () => {
  assert.doesNotMatch(readFileSync(new URL('../prompts/peer.md', import.meta.url), 'utf8'), /fifteen lines/);
});
