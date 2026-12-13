import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { parseTypes, REVIEW_TYPES, reviewAll, sectionReviews, verdictOf } from '../reviewer.ts';

const same = () => 'default';
// Answers each single-type call from `texts`; a grouped call is not expected here.
const answering = (texts: Record<string, string>) => async (_spec: string, types: string[]) => ({ text: texts[types[0]] ?? 'APPROVE' });

test('a missing types list is refused by parseTypes only when it is not a non-empty list of known names', () => {
  assert.deepEqual(parseTypes(['code', 'safety']), ['code', 'safety']);
  assert.equal(typeof parseTypes(['bogus']), 'string');
  assert.equal(typeof parseTypes([]), 'string');
  assert.equal(typeof parseTypes('code'), 'string');
});

test('a code review prefixes its findings with the type and reports one review', async () => {
  const review = await reviewAll(['code'], same, answering({ code: 'NIT: a.ts:1 name.\nAPPROVE' }), 'x');
  assert.deepEqual(review, { approved: true, findings: ['[code] NIT: a.ts:1 name.', '[code] APPROVE'], reviews: [{ type: 'code', approved: true, findings: ['NIT: a.ts:1 name.', 'APPROVE'] }] });
});

test('two types give two reviews in order, and one REQUEST CHANGES blocks the whole', async () => {
  const review = await reviewAll(['code', 'safety'], (type) => type, answering({ safety: 'CRITICAL: a.ts:1 injection.\nREQUEST CHANGES' }), 'x');
  assert.ok('reviews' in review);
  assert.deepEqual(review.reviews.map((item) => [item.type, item.approved]), [['code', true], ['safety', false]]);
  assert.equal(review.approved, false);
  assert.ok(review.findings.includes('[safety] CRITICAL: a.ts:1 injection.'));
});

test('a model that throws or answers with an error gives an error', async () => {
  const thrown = await reviewAll(['code', 'ux'], (type) => type, async (_spec, types) => { if (types[0] === 'ux') throw new Error('boom'); return { text: 'APPROVE' }; }, 'x');
  assert.ok('error' in thrown);
  const failed = await reviewAll(['code'], same, async () => ({ error: 'down' }), 'x');
  assert.ok('error' in failed);
});

test('every type has a prompt, and the code prompt has no Security dimension while the safety prompt marks prompt injection CRITICAL', () => {
  const prompt = (type: string) => readFileSync(new URL(`../prompts/reviewer-${type}.md`, import.meta.url), 'utf8');
  for (const type of REVIEW_TYPES) assert.match(prompt(type), /REQUEST CHANGES/);
  assert.doesNotMatch(prompt('code'), /\*\*Security/);
  assert.match(prompt('safety'), /Prompt injection[^\n]*CRITICAL/);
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
