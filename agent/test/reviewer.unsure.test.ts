import assert from 'node:assert/strict';
import test from 'node:test';
import { judgeReviews } from '../reviewer.ts';

const REVIEWS = [{ type: 'safety' as const, approved: false, findings: ['CRITICAL: a.ts:2 injection; escape', 'REQUIRED: b.ts:5 leak; close'] }];
const finding = (level: string, source: number | null = 1) => ({ source, level, file: 'a.ts', line: 2, issue: `${level} issue`, fix: 'fix' });
const answer = (findings: unknown[], disputed: number[]) => async () => ({ args: { findings, disputed } });

test('a disputed CRITICAL finding makes the verdict unsure and lists it', async () => {
  const judged = await judgeReviews(answer([finding('REQUIRED', 2), finding('CRITICAL')], [1]), 'x', REVIEWS);
  assert.deepEqual(judged, { approved: false, unsure: true, disputed: ['CRITICAL: a.ts:2 CRITICAL issue; fix'], findings: 'CRITICAL: a.ts:2 CRITICAL issue; fix\nREQUIRED: a.ts:2 REQUIRED issue; fix' });
});

test('a disputed CRITICAL copy of a duplicate finding disputes the one kept', async () => {
  const judged = await judgeReviews(answer([finding('CRITICAL'), finding('CRITICAL')], [1]), 'x', REVIEWS);
  assert.deepEqual(judged, { approved: false, unsure: true, disputed: ['CRITICAL: a.ts:2 CRITICAL issue; fix'], findings: 'CRITICAL: a.ts:2 CRITICAL issue; fix' });
});

test('a disputed index pointing at a REQUIRED or OPTIONAL finding does not make the verdict unsure', async () => {
  const judged = await judgeReviews(answer([finding('REQUIRED', 2), finding('OPTIONAL')], [0, 1]), 'x', REVIEWS);
  assert.equal(judged.unsure, undefined);
  assert.equal(judged.approved, false);
  const optional = await judgeReviews(answer([finding('OPTIONAL')], [0]), 'x', REVIEWS);
  assert.deepEqual(optional, { approved: true, findings: 'OPTIONAL: a.ts:2 OPTIONAL issue; fix' });
});

test('disputed indexes count in the array as submitted, even when an earlier finding is dropped', async () => {
  const judged = await judgeReviews(answer([finding('OPTIONAL', null), finding('CRITICAL')], [1]), 'x', REVIEWS);
  assert.equal(judged.unsure, true);
  const dropped = await judgeReviews(answer([finding('OPTIONAL', null), finding('CRITICAL')], [0]), 'x', REVIEWS);
  assert.equal(dropped.unsure, undefined);
  assert.equal(dropped.approved, false);
});

test('an index of a dropped finding disputes nothing', async () => {
  const judged = await judgeReviews(answer([finding('OPTIONAL', null)], [0]), 'x', REVIEWS);
  assert.deepEqual(judged, { approved: true, findings: 'no findings' });
});
