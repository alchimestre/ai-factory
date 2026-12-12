import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createTail } from '../tail.ts';

test('chunks smaller than the limit are kept whole and in order', () => {
  const tail = createTail(10);
  tail.push(Buffer.from('abc'));
  tail.push(Buffer.from('def'));
  assert.equal(tail.toString(), 'abcdef');
});

test('output exactly the limit is kept whole', () => {
  const tail = createTail(6);
  tail.push(Buffer.from('abc'));
  tail.push(Buffer.from('def'));
  assert.equal(tail.toString(), 'abcdef');
});

test('older bytes are dropped as new ones arrive', () => {
  const tail = createTail(5);
  tail.push(Buffer.from('abcd'));
  tail.push(Buffer.from('efg'));
  assert.equal(tail.toString(), 'cdefg');
});

test('a chunk larger than the limit is trimmed to its last bytes', () => {
  const tail = createTail(4);
  tail.push(Buffer.from('xy'));
  tail.push(Buffer.from('0123456789'));
  assert.equal(tail.toString(), '6789');
});

test('a multi-byte character split across chunks decodes intact', () => {
  const bytes = Buffer.from('a€b');
  const tail = createTail(100);
  tail.push(bytes.subarray(0, 2));
  tail.push(bytes.subarray(2));
  assert.equal(tail.toString(), 'a€b');
});

test('a multi-byte character cut at the start becomes a replacement character', () => {
  const tail = createTail(3);
  tail.push(Buffer.from('€ab'));
  assert.equal(tail.toString(), '\uFFFDab');
});
