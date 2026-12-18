import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { askForCall } from '../advisor.ts';
import { REVIEW_NAMES } from '../brief.ts';
import { addedLines, instructionsFor, parseTypes, REVIEW_TOOL, reviewAll, type ReviewType } from '../reviewer.ts';

const DIFF = 'diff --git a/a.ts b/a.ts\n--- a/a.ts\n+++ b/a.ts\n@@ -1,2 +10,3 @@\n x\n+y\n z\n';
const CONTENT = `BRIEF:\nThe API must answer 404.\n\nDIFF:\n${DIFF}`;
const finding = (extra: Record<string, unknown> = {}) => ({ level: 'CRITICAL', file: 'a.ts', line: 11, issue: 'bad', fix: 'fix it', ...extra });
const answering = (reviews: unknown[]) => async () => ({ args: { reviews } });

test('a missing types list is refused by parseTypes only when it is not a non-empty list of known names', () => {
  assert.deepEqual(parseTypes(['code', 'safety']), ['code', 'safety']);
  assert.equal(typeof parseTypes(['bogus']), 'string');
  assert.equal(typeof parseTypes([]), 'string');
  assert.equal(typeof parseTypes('code'), 'string');
});

test('a finding on the diff keeps its level and is rendered as LEVEL: file:line issue; fix', async () => {
  const review = await reviewAll(['code'], answering([{ type: 'code', findings: [finding()] }]), CONTENT);
  assert.deepEqual(review, { approved: false, findings: ['[code] CRITICAL: a.ts:11 bad; fix it'], reviews: [{ type: 'code', approved: false, findings: ['CRITICAL: a.ts:11 bad; fix it'] }] });
});

test('findings are sorted most severe first', async () => {
  const review = await reviewAll(['code'], answering([{ type: 'code', findings: [finding({ level: 'NIT' }), finding({ level: 'OPTIONAL' }), finding({ level: 'REQUIRED' }), finding()] }]), CONTENT);
  assert.ok('reviews' in review);
  assert.deepEqual(review.reviews[0].findings.map((line) => line.split(':')[0]), ['CRITICAL', 'REQUIRED', 'OPTIONAL', 'NIT']);
});

test('an answer with only text, even APPROVE, is not approved', async () => {
  const review = await reviewAll(['code'], async () => ({ text: 'APPROVE' }) as never, CONTENT);
  assert.ok('reviews' in review);
  assert.equal(review.approved, false);
  assert.match(review.findings.join('\n'), /no review for type code/);
});

test('no submit_review call gives a rejection that names the reason', async () => {
  const review = await reviewAll(['code'], async () => ({ error: 'no submit_review call', noCall: true as const }), CONTENT);
  assert.ok('reviews' in review);
  assert.equal(review.approved, false);
  assert.match(review.findings.join('\n'), /reviewer returned no submit_review call/);
});

test('a provider error text starting with "no " is a failed call, not a rejection', async () => {
  const review = await reviewAll(['code'], async () => ({ error: 'no capacity' }), CONTENT);
  assert.ok('error' in review);
  assert.match(review.error, /did not answer: no capacity/);
});

test('a CRITICAL finding outside the diff new side becomes OPTIONAL and the review is approved', async () => {
  for (const place of [{ file: 'a.ts', line: 9 }, { file: 'a.ts', line: 13 }, { file: 'other.ts', line: 11 }]) {
    const review = await reviewAll(['code'], answering([{ type: 'code', findings: [finding(place)] }]), CONTENT);
    assert.ok('reviews' in review);
    assert.equal(review.approved, true);
    assert.match(review.reviews[0].findings[0], /^OPTIONAL: /);
  }
});

test('a blocking finding on a context line of the diff becomes OPTIONAL', async () => {
  for (const line of [10, 12]) {
    const review = await reviewAll(['code'], answering([{ type: 'code', findings: [finding({ line })] }]), CONTENT);
    assert.ok('reviews' in review);
    assert.match(review.reviews[0].findings[0], /^OPTIONAL: /);
  }
});

test('a blocking finding with an empty fix becomes OPTIONAL', async () => {
  const review = await reviewAll(['code'], answering([{ type: 'code', findings: [finding({ fix: '' })] }]), CONTENT);
  assert.ok('reviews' in review);
  assert.match(review.reviews[0].findings[0], /^OPTIONAL: /);
});

test('a REQUIRED finding whose briefQuote is not in the brief does not block, one whose quote is there does', async () => {
  const invented = await reviewAll(['code'], answering([{ type: 'code', findings: [finding({ level: 'REQUIRED', briefQuote: 'must answer 500' })] }]), CONTENT);
  assert.equal('approved' in invented && invented.approved, true);
  const quoted = await reviewAll(['code'], answering([{ type: 'code', findings: [finding({ level: 'REQUIRED', briefQuote: 'must answer 404' })] }]), CONTENT);
  assert.equal('approved' in quoted && quoted.approved, false);
});

test('at most ten findings per type are kept, the most severe first', async () => {
  const many = [...Array.from({ length: 12 }, () => finding({ level: 'NIT' })), finding()];
  const review = await reviewAll(['code'], answering([{ type: 'code', findings: many }]), CONTENT);
  assert.ok('reviews' in review);
  assert.equal(review.reviews[0].findings.length, 10);
  assert.match(review.reviews[0].findings[0], /^CRITICAL/);
});

test('a grouped call gives one review per type, and a type with no entry is not approved', async () => {
  const calls: string[][] = [];
  const ask = async (types: string[]) => (calls.push(types), { args: { reviews: [{ type: 'code', findings: [] }] } });
  const review = await reviewAll(['code', 'safety'], ask, CONTENT);
  assert.deepEqual(calls, [['code', 'safety']]);
  assert.ok('reviews' in review);
  assert.deepEqual(review.reviews.map((item) => [item.type, item.approved]), [['code', true], ['safety', false]]);
  assert.match(review.findings.join('\n'), /\[safety\] REQUIRED: no review for type safety/);
  assert.equal(review.approved, false);
});

test('a model that throws or fails to answer gives an error', async () => {
  const thrown = await reviewAll(['code', 'ux'], async (types) => { if (types[0] === 'ux') throw new Error('boom'); return { args: { reviews: [] } }; }, CONTENT);
  assert.ok('error' in thrown);
  const failed = await reviewAll(['code'], async () => ({ error: 'down' }), CONTENT);
  assert.ok('error' in failed);
});

test('addedLines lists the new-side line of each added line by file, not context lines, and skips deleted files', () => {
  const diff = 'diff --git a/a b/a\n--- a/a\n+++ b/a\n@@ -1,2 +1,2 @@\n-x\n+++ not a header\n z\n@@ -9 +9,0 @@\n-gone\ndiff --git a/d b/d\n--- a/d\n+++ /dev/null\n@@ -1 +0,0 @@\n-d\n';
  assert.deepEqual([...addedLines(diff)], [['a', new Set([1])]]);
});

test('askForCall returns the arguments of the first call to the tool and sends only that tool', async () => {
  let sent: { tools?: { name: string }[] } = {};
  const models = {
    getModel: () => ({}),
    completeSimple: async (_model: unknown, context: typeof sent) => {
      sent = context;
      return { stopReason: 'toolUse', content: [{ type: 'text', text: 'hi' }, { type: 'toolCall', id: '1', name: 'other', arguments: { no: 1 } }, { type: 'toolCall', id: '2', name: 'submit_review', arguments: { reviews: [] } }] };
    },
  } as never;
  const spec = { provider: 'p', modelId: 'm', thinkingLevel: 'off' } as never;
  assert.deepEqual(await askForCall(models, spec, 'sys', 'x', REVIEW_TOOL, 'reviewer'), { args: { reviews: [] } });
  assert.deepEqual(sent.tools?.map((tool) => tool.name), ['submit_review']);
});

test('askForCall returns an error when the answer has no such call or the model throws', async () => {
  const spec = { provider: 'p', modelId: 'm', thinkingLevel: 'off' } as never;
  const texting = { getModel: () => ({}), completeSimple: async () => ({ stopReason: 'stop', content: [{ type: 'text', text: 'APPROVE' }] }) } as never;
  const noCall = await askForCall(texting, spec, 's', 'x', REVIEW_TOOL, 'reviewer');
  assert.ok('error' in noCall);
  assert.equal('noCall' in noCall && noCall.noCall, true);
  const failing = { getModel: () => ({}), completeSimple: async () => ({ stopReason: 'error', errorMessage: 'no capacity', content: [] }) } as never;
  const failed = await askForCall(failing, spec, 's', 'x', REVIEW_TOOL, 'reviewer');
  assert.deepEqual(failed, { error: 'no capacity' });
  assert.equal('noCall' in failed, false);
  const throwing = { getModel: () => ({}), completeSimple: async () => { throw new Error('boom'); } } as never;
  assert.match((await askForCall(throwing, spec, 's', 'x', REVIEW_TOOL, 'reviewer') as { error: string }).error, /boom/);
});

test('every call holds the shared rules exactly once and each type keeps its own rules', () => {
  const prompts = Object.fromEntries(REVIEW_NAMES.map((type) => [type, readFileSync(new URL(`../prompts/reviewer-${type}.md`, import.meta.url), 'utf8')])) as Record<ReviewType, string>;
  const rules = readFileSync(new URL('../prompts/reviewer-rules.md', import.meta.url), 'utf8');
  const rule = 'Do not praise, summarise or rewrite the code.';
  const count = (text: string) => text.split(rule).length - 1;
  for (const types of [['code'], ['safety'], ['ui'], ['ux'], ['code', 'safety'], ['ui', 'ux']] as ReviewType[][]) {
    const text = instructionsFor(types, prompts, rules);
    assert.equal(count(text), 1, types.join());
    assert.match(text, /Severity/);
    assert.match(text, /submit_review/);
  }
  assert.match(instructionsFor(['code'], prompts, rules), /it names the brief requirement the diff breaks/);
  assert.match(instructionsFor(['safety'], prompts, rules), /a hole a concrete input shows blocks even when the brief says nothing about it/);
});
