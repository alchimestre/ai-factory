import assert from 'node:assert/strict';
import test from 'node:test';
import { judgeReviews, parseReviewMerge, reviewWith } from '../reviewer.ts';

const REVIEWS = [
  { type: 'code' as const, approved: true, findings: ['NIT: a.ts:1 name; rename'] },
  { type: 'safety' as const, approved: false, findings: ['CRITICAL: a.ts:2 injection; escape'] },
];
const judgement = (...findings: Record<string, unknown>[]) => ({ args: { findings, disputed: [] } });
const kept = (extra: Record<string, unknown> = {}) => ({ source: 2, level: 'CRITICAL', file: 'a.ts', line: 2, issue: 'injection', fix: 'escape', ...extra });

test('REVIEW_MERGE defaults to advisory and refuses an unknown value, naming it', () => {
  assert.equal(parseReviewMerge(undefined), 'advisory');
  assert.equal(parseReviewMerge('advisory'), 'advisory');
  assert.equal(parseReviewMerge('judge'), 'judge');
  assert.throws(() => parseReviewMerge('strict'), /strict/);
});

test('the judge is asked once with the brief, the diff and every type\'s numbered findings', async () => {
  const asked: string[] = [];
  const judged = await judgeReviews(async (content) => (asked.push(content), judgement(kept())), 'BRIEF:\nB\n\nDIFF:\nD', REVIEWS);
  assert.equal(asked.length, 1);
  assert.match(asked[0], /BRIEF:\nB[\s\S]*DIFF:\nD[\s\S]*## code\n```code\n1\. NIT: a.ts:1 name[\s\S]*## safety\n```safety\n2\. CRITICAL: a.ts:2 injection/);
  assert.deepEqual(judged, { approved: false, findings: 'CRITICAL: a.ts:2 injection; escape' });
});

test('a judgement with no findings approves', async () => {
  assert.deepEqual(await judgeReviews(async () => judgement(), 'x', REVIEWS), { approved: true, findings: 'no findings' });
});

test('a judge that fails does not approve and reports the error', async () => {
  const down = await judgeReviews(async () => ({ error: 'model down' }), 'x', REVIEWS);
  assert.equal(down.approved, false);
  assert.equal(down.error, 'model down');
  const thrown = await judgeReviews(async () => { throw new Error('boom'); }, 'x', REVIEWS);
  assert.equal(thrown.approved, false);
  assert.match(thrown.error ?? '', /boom/);
});

test('an answer with no submit_judgement call is not approved and the reason is a finding', async () => {
  const judged = await judgeReviews(async () => ({ error: 'no submit_judgement call', noCall: true as const }), 'x', REVIEWS);
  assert.equal(judged.approved, false);
  assert.match(judged.findings, /no submit_judgement call/);
  assert.equal(judged.error, undefined);
});

test('a judge error text starting with "no " is a failed call reported as error', async () => {
  const judged = await judgeReviews(async () => ({ error: 'no capacity' }), 'x', REVIEWS);
  assert.equal(judged.approved, false);
  assert.equal(judged.error, 'no capacity');
});

test('a new OPTIONAL finding with a null source is dropped and a new CRITICAL one is kept', async () => {
  const dropped = await judgeReviews(async () => judgement(kept({ source: null, level: 'OPTIONAL', issue: 'new' })), 'x', REVIEWS);
  assert.deepEqual(dropped, { approved: true, findings: 'no findings' });
  const required = await judgeReviews(async () => judgement(kept({ source: null, level: 'REQUIRED', issue: 'new' })), 'x', REVIEWS);
  assert.equal(required.approved, true);
  const critical = await judgeReviews(async () => judgement(kept({ source: null, issue: 'new' })), 'x', REVIEWS);
  assert.deepEqual(critical, { approved: false, findings: 'CRITICAL: a.ts:2 new; escape' });
});

test('findings with the same file, line and issue collapse into one', async () => {
  const judged = await judgeReviews(async () => judgement(kept(), kept()), 'x', REVIEWS);
  assert.deepEqual(judged, { approved: false, findings: 'CRITICAL: a.ts:2 injection; escape' });
});

test('a REQUIRED finding blocks and OPTIONAL and NIT findings do not', async () => {
  assert.equal((await judgeReviews(async () => judgement(kept({ level: 'REQUIRED' })), 'x', REVIEWS)).approved, false);
  assert.equal((await judgeReviews(async () => judgement(kept({ level: 'OPTIONAL' }), kept({ level: 'NIT', source: 1 })), 'x', REVIEWS)).approved, true);
});

test('the judge-mode handler sends numbered findings to the model and returns its rejecting verdict', async () => {
  const asked: string[] = [];
  const review = await reviewWith(['code'], { merge: 'judge' },
    async () => ({ args: { reviews: [{ type: 'code', findings: [{ level: 'NIT', file: 'a.ts', line: 1, issue: 'name', fix: 'rename' }] }] } }),
    async (content) => (asked.push(content), judgement(kept({ source: 1, level: 'REQUIRED' }))),
    'BRIEF:\nB\n\nDIFF:\nD');
  assert.match(asked[0], /BRIEF:\nB\n\nDIFF:\nD\n\nFINDINGS:\n## code\n```code\n1\. NIT: a.ts:1 name; rename\n```/);
  assert.deepEqual('judged' in review && review.judged, { approved: false, findings: 'REQUIRED: a.ts:2 injection; escape' });
});

test('a reviewer that throws in judge mode answers only an error and never calls the judge', async () => {
  let judgeCalls = 0;
  const review = await reviewWith(['code', 'ui'], { merge: 'judge' },
    async (group) => { if (group[0] === 'ui') throw new Error('model exploded'); return { args: { reviews: [] } }; },
    async () => (judgeCalls++, judgement()), 'x');
  assert.deepEqual(Object.keys(review), ['error']);
  assert.match('error' in review ? review.error : '', /model exploded/);
  assert.equal(judgeCalls, 0);
});

test('a judge that fails in judge mode answers only an error', async () => {
  for (const judge of [async () => ({ error: 'judge down' }), async () => { throw new Error('judge boom'); }]) {
    const review = await reviewWith(['code'], { merge: 'judge' }, async () => ({ args: { reviews: [{ type: 'code', findings: [] }] } }), judge, 'x');
    assert.deepEqual(Object.keys(review), ['error']);
    assert.ok('error' in review && review.error.length > 0);
  }
});
