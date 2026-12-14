import assert from 'node:assert/strict';
import { test } from 'node:test';
import { answerQuestions, formatQuestion, parseVerdictLine, plainText } from '../operator-questions.ts';
import type { Question } from '../questions.ts';

test('pass parses to a pass verdict, in any case', () => {
  assert.deepEqual(parseVerdictLine('  PASS '), { verdict: 'pass' });
});

test('fail with a note keeps the note and its case', () => {
  assert.deepEqual(parseVerdictLine('Fail too Slow'), { verdict: 'fail', note: 'too Slow' });
});

test('fail without a note has no note', () => {
  assert.deepEqual(parseVerdictLine('fail'), { verdict: 'fail' });
});

test('an empty line, maybe, and a note over 2000 characters are refused', () => {
  assert.equal(parseVerdictLine(''), null);
  assert.equal(parseVerdictLine('maybe'), null);
  assert.equal(parseVerdictLine(`fail ${'x'.repeat(2001)}`), null);
  assert.deepEqual(parseVerdictLine(`fail ${'x'.repeat(2000)}`), { verdict: 'fail', note: 'x'.repeat(2000) });
});

test('plainText turns each control character into one space', () => {
  assert.equal(plainText('a\nb\r\tc\u001b[31md\u007fe\u0085f'), 'a b  c [31md e f');
});

test('plainText leaves other text alone', () => {
  assert.equal(plainText('é ✓ 日本'), 'é ✓ 日本');
  assert.equal(plainText(''), '');
});

test('a finding with a newline prints on one line', () => {
  const review: Question = { id: 'e'.repeat(16), kind: 'review', feature: 'cart', commit: 'abc', findings: ['one\ntwo', 'three'], asked: 'x' };
  const lines = formatQuestion(review).join('\n').split('\n');
  // blank line + header + 2 findings
  assert.equal(lines.length, 4);
});

test('escape sequences in feature and scenario never reach the output', () => {
  const q: Question = { id: 'f'.repeat(16), kind: 'judge', feature: 'a\u001b[2J', commit: 'abc', scenarios: ['s\u001b[2J'], asked: 'x' };
  assert.ok(!formatQuestion(q).join('\n').includes('\u001b'));
});

const question = (id: string): Question => ({ id, kind: 'judge', feature: 'cart', commit: 'abc123', scenarios: ['adds an item', 'removes it'], asked: '2024-01-01T00:00:00.000Z' });

// A fake orchestrator: lists `open` questions, records posts, and aborts the loop once `lines` are used up and a poll has repeated.
function setup(open: Question[], lines: string[], status = 200) {
  const stop = new AbortController();
  const posts: { url: string; body: unknown }[] = [];
  const printed: string[] = [];
  const logged: string[] = [];
  let polls = 0;
  const fake = (async (url: string, init?: RequestInit) => {
    if (init?.method === 'POST') {
      posts.push({ url, body: JSON.parse(String(init.body)) });
      return new Response(JSON.stringify({ ok: status === 200 }), { status });
    }
    if (++polls >= 2) stop.abort();
    return new Response(JSON.stringify({ questions: open }));
  }) as unknown as typeof fetch;
  const ask = async () => lines.shift();
  const run = () => answerQuestions({ baseUrl: 'http://o', signal: stop.signal, ask, fetch: fake, print: (t) => printed.push(t), log: (t) => logged.push(t), intervalMs: 1 });
  return { run, posts, printed, logged };
}

test('a question is printed with its feature, commit and scenarios, and the answer is posted once', async () => {
  const { run, posts, printed } = setup([question('a'.repeat(16))], ['fail too slow']);
  await run();
  assert.deepEqual(posts, [{ url: `http://o/questions/${'a'.repeat(16)}`, body: { verdict: 'fail', note: 'too slow' } }]);
  const text = printed.join('\n');
  for (const part of ['cart', 'abc123', 'adds an item', 'removes it']) assert.match(text, new RegExp(part));
});

test('a review question is printed with its kind and each finding', async () => {
  const review: Question = { id: 'd'.repeat(16), kind: 'review', feature: 'cart', commit: 'abc123', findings: ['CRITICAL: a.ts:1 x', 'CRITICAL: b.ts:2 y'], asked: '2024-01-01T00:00:00.000Z' };
  const { run, printed } = setup([review], ['pass']);
  await run();
  const text = printed.join('\n');
  for (const part of ['review', 'CRITICAL: a.ts:1 x', 'CRITICAL: b.ts:2 y']) assert.ok(text.includes(part), part);
});

test('three invalid lines skip the question without posting', async () => {
  const { run, posts, printed } = setup([question('b'.repeat(16))], ['', 'maybe', 'x', 'pass']);
  await run();
  assert.deepEqual(posts, []);
  assert.match(printed.join('\n'), /Skipping/);
});

test('an invalid line is asked again and the next valid one is posted', async () => {
  const { run, posts } = setup([question('c'.repeat(16))], ['maybe', 'PASS']);
  await run();
  assert.deepEqual(posts.map((post) => post.body), [{ verdict: 'pass' }]);
});

test('a 404 on post is logged as one line and the loop goes on', async () => {
  const { run, logged } = setup([question('d'.repeat(16))], ['pass'], 404);
  await run();
  assert.equal(logged.length, 1);
  assert.match(logged[0], /timed out or was already answered/);
});

test('a failed poll is logged and does not throw', async () => {
  const stop = new AbortController();
  const logged: string[] = [];
  let calls = 0;
  const broken = (async () => {
    if (++calls > 1) stop.abort();
    throw new Error('connection refused');
  }) as unknown as typeof fetch;
  await answerQuestions({ baseUrl: 'http://o', signal: stop.signal, ask: async () => 'pass', fetch: broken, log: (t) => logged.push(t), intervalMs: 1 });
  assert.deepEqual(logged, ['questions: poll failed: connection refused']);
});

test('a poll answered 500 is logged', async () => {
  const stop = new AbortController();
  const logged: string[] = [];
  const failing = (async () => {
    stop.abort();
    return new Response('{}', { status: 500 });
  }) as unknown as typeof fetch;
  await answerQuestions({ baseUrl: 'http://o', signal: stop.signal, ask: async () => 'pass', fetch: failing, log: (t) => logged.push(t), intervalMs: 1 });
  assert.deepEqual(logged, ['questions: poll answered 500']);
});
