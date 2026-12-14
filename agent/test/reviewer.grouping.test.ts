import assert from 'node:assert/strict';
import test from 'node:test';
import { instructionsFor, reviewAll } from '../reviewer.ts';

type Call = { types: string[] };
const recording = (calls: Call[], reviews: (types: string[]) => unknown[]) => async (types: string[]) => {
  calls.push({ types });
  return { args: { reviews: reviews(types) } };
};
const empty = (types: string[]) => types.map((type) => ({ type, findings: [] }));
const CONTENT = 'BRIEF:\nB\n\nDIFF:\n--- a/a.ts\n+++ b/a.ts\n@@ -1 +1,3 @@\n x\n+y\n+z\n';

test('code and safety share one call and its entries become one review each', async () => {
  const calls: Call[] = [];
  const reviews = [
    { type: 'code', findings: [{ level: 'NIT', file: 'a.ts', line: 1, issue: 'name', fix: 'rename' }] },
    { type: 'safety', findings: [{ level: 'CRITICAL', file: 'a.ts', line: 2, issue: 'injection', fix: 'escape' }] },
  ];
  const review = await reviewAll(['code', 'safety'], recording(calls, () => reviews), CONTENT);
  assert.deepEqual(calls, [{ types: ['code', 'safety'] }]);
  assert.ok('reviews' in review);
  assert.deepEqual(review.reviews.map((item) => [item.type, item.approved]), [['code', true], ['safety', false]]);
  assert.equal(review.approved, false);
  assert.ok(review.findings.includes('[safety] CRITICAL: a.ts:2 injection; escape'));
});

test('all four types make two calls: code with safety, ui with ux', async () => {
  const calls: Call[] = [];
  const review = await reviewAll(['safety', 'ui', 'code', 'ux'], recording(calls, empty), 'x');
  assert.deepEqual(calls.map((call) => call.types.sort()).sort(), [['code', 'safety'], ['ui', 'ux']]);
  assert.ok('reviews' in review);
  assert.deepEqual(review.reviews.map((item) => item.type), ['safety', 'ui', 'code', 'ux']);
  assert.equal(review.approved, true);
});

test('ui and ux never share a call with code even without evidence', async () => {
  const calls: Call[] = [];
  await reviewAll(['code', 'ui'], recording(calls, empty), 'x');
  assert.equal(calls.length, 2);
});

test('a grouped answer missing an entry does not approve that type', async () => {
  const review = await reviewAll(['code', 'ux', 'safety', 'ui'], recording([], () => [{ type: 'code', findings: [] }]), 'x');
  assert.ok('reviews' in review);
  assert.deepEqual(review.reviews.map((item) => item.approved), [true, false, false, false]);
  assert.match(review.findings.join('\n'), /\[safety\] REQUIRED: no review for type safety/);
  assert.match(review.findings.join('\n'), /\[ux\] REQUIRED: no review for type ux/);
});

test('a failing call gives an error', async () => {
  const review = await reviewAll(['code', 'ui'], async (types) => (types.includes('ui') ? { error: 'down' } : { args: { reviews: empty(types) } }), 'x');
  assert.ok('error' in review);
});

const count = (text: string, part: string) => text.split(part).length - 1;

test('instructions hold the shared rules once, for one type and for a group', () => {
  const prompts = { code: 'CODEPROMPT', ux: 'UX', ui: 'UI', safety: 'SAFETYPROMPT' };
  const single = instructionsFor(['code'], prompts, 'SHAREDRULES');
  assert.match(single, /^CODEPROMPT/);
  assert.equal(count(single, 'SHAREDRULES'), 1);
  const joined = instructionsFor(['code', 'safety'], prompts, 'SHAREDRULES');
  assert.match(joined, /CODEPROMPT[\s\S]*SAFETYPROMPT/);
  assert.match(joined, /one entry in reviews per type \(code, safety\)/);
  assert.equal(count(joined, 'SHAREDRULES'), 1);
});
