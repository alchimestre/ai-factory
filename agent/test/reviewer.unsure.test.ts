import assert from 'node:assert/strict';
import test from 'node:test';
import { judgeReviews } from '../reviewer.ts';

const REVIEWS = [{ type: 'safety' as const, approved: false, findings: ['CRITICAL: a.ts:2 injection.'] }];

test('an UNSURE reply lists the disputed findings', async () => {
  const text = 'CRITICAL: a.ts:2 injection?\n\n## Disputed\nCRITICAL: a.ts:2 injection?\nCRITICAL: b.ts:5 leak?\nUNSURE';
  const judged = await judgeReviews(async () => ({ text }), 'x', REVIEWS);
  assert.equal(judged.approved, false);
  assert.equal(judged.unsure, true);
  assert.deepEqual(judged.disputed, ['CRITICAL: a.ts:2 injection?', 'CRITICAL: b.ts:5 leak?']);
});

test('an APPROVE reply has no unsure or disputed', async () => {
  const judged = await judgeReviews(async () => ({ text: 'APPROVE' }), 'x', REVIEWS);
  assert.deepEqual(judged, { approved: true, findings: 'APPROVE' });
});

test('an UNSURE reply with nothing under Disputed does not approve and is not unsure', async () => {
  const judged = await judgeReviews(async () => ({ text: 'UNSURE' }), 'x', REVIEWS);
  assert.equal(judged.approved, false);
  assert.equal(judged.unsure, undefined);
  assert.ok(judged.error);
});
