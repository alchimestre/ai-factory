import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { REVIEW_NAMES } from '../brief.ts';
import { instructionsFor, parseTypes, reviewAll, sectionReviews, verdictOf, type ReviewType } from '../reviewer.ts';

// Answers each single-type call from `texts`; a grouped call is not expected here.
const answering = (texts: Record<string, string>) => async (types: string[]) => ({ text: texts[types[0]] ?? 'APPROVE' });

test('a missing types list is refused by parseTypes only when it is not a non-empty list of known names', () => {
  assert.deepEqual(parseTypes(['code', 'safety']), ['code', 'safety']);
  assert.equal(typeof parseTypes(['bogus']), 'string');
  assert.equal(typeof parseTypes([]), 'string');
  assert.equal(typeof parseTypes('code'), 'string');
});

test('a code review prefixes its findings with the type and reports one review', async () => {
  const review = await reviewAll(['code'], answering({ code: 'NIT: a.ts:1 name.\nAPPROVE' }), 'x');
  assert.deepEqual(review, { approved: true, findings: ['[code] NIT: a.ts:1 name.', '[code] APPROVE'], reviews: [{ type: 'code', approved: true, findings: ['NIT: a.ts:1 name.', 'APPROVE'] }] });
});

test('two types give two reviews in order, and one REQUEST CHANGES blocks the whole', async () => {
  const grouped = async () => ({ text: '## code\nAPPROVE\n\n## safety\nCRITICAL: a.ts:1 injection.\nREQUEST CHANGES' });
  const review = await reviewAll(['code', 'safety'], grouped, 'x');
  assert.ok('reviews' in review);
  assert.deepEqual(review.reviews.map((item) => [item.type, item.approved]), [['code', true], ['safety', false]]);
  assert.equal(review.approved, false);
  assert.ok(review.findings.includes('[safety] CRITICAL: a.ts:1 injection.'));
});

test('a model that throws or answers with an error gives an error', async () => {
  const thrown = await reviewAll(['code', 'ux'], async (types) => { if (types[0] === 'ux') throw new Error('boom'); return { text: 'APPROVE' }; }, 'x');
  assert.ok('error' in thrown);
  const failed = await reviewAll(['code'], async () => ({ error: 'down' }), 'x');
  assert.ok('error' in failed);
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
  }
  assert.match(instructionsFor(['code'], prompts, rules), /it names the brief requirement the diff breaks/);
  assert.match(instructionsFor(['safety'], prompts, rules), /a hole a concrete input shows blocks even when the brief says nothing about it/);
});

test('the closing verdict line decides, even after a withdrawn finding', () => {
  assert.equal(verdictOf('REQUIRED: server.js:9 no limit. On reflection this is not a blocking defect.\n\nAPPROVE  \n\n').approved, true);
  assert.equal(verdictOf('OPTIONAL: server.js:1 naming.\nREQUEST CHANGES').approved, false);
});

test('a single-type answer whose last line is not exactly APPROVE or REQUEST CHANGES is not approved', () => {
  for (const last of ['REQUEST CHANGES.', 'Approve', 'APPROVE!', 'LGTM', '**APPROVE**']) assert.equal(verdictOf(`NIT: a.ts:1 name.\n${last}`).approved, false, last);
  assert.equal(verdictOf('REQUEST CHANGES\n\n').approved, false);
});

test('an empty or whitespace-only single-type answer is not approved', () => {
  assert.equal(verdictOf('').approved, false);
  assert.equal(verdictOf(' \n\t\n').approved, false);
});

test('a grouped answer repeating a section rejects that type only', () => {
  const text = '## code\nAPPROVE\n## safety\nAPPROVE\n## code\nAPPROVE';
  assert.deepEqual(sectionReviews(['code', 'safety'], text), [
    { type: 'code', approved: false, findings: ['the review repeated its code section'] },
    { type: 'safety', approved: true, findings: ['APPROVE'] },
  ]);
});

test('a review blocks on a CRITICAL or REQUIRED finding and approves with only OPTIONAL or NIT ones', () => {
  assert.deepEqual(verdictOf('REQUIRED: test/a.test.js:3 asserts nothing.\nNIT: x\nREQUEST CHANGES'), { approved: false, findings: 'REQUIRED: test/a.test.js:3 asserts nothing.\nNIT: x\nREQUEST CHANGES' });
  assert.equal(verdictOf('  CRITICAL: server.js:9 no body limit.').approved, false);
  assert.equal(verdictOf('1. **Required:** server.js:9 no body limit.').approved, false);
  assert.equal(verdictOf('- CRITICAL: server.js:9 no body limit.').approved, false);
  assert.equal(verdictOf('OPTIONAL: server.js:1 the REQUIRED: header check could be shared.\nAPPROVE').approved, true);
});
