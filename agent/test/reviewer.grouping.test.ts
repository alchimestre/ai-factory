import assert from 'node:assert/strict';
import test from 'node:test';
import { instructionsFor, reviewAll } from '../reviewer.ts';

type Call = { types: string[] };
const recording = (calls: Call[], text: (types: string[]) => string) => async (types: string[]) => {
  calls.push({ types });
  return { text: text(types) };
};

test('code and safety share one call and its sections become one review each', async () => {
  const calls: Call[] = [];
  const reply = '## code\nNIT: a.ts:1 name.\nAPPROVE\n\n## safety\nCRITICAL: a.ts:2 injection.\nREQUEST CHANGES';
  const review = await reviewAll(['code', 'safety'], recording(calls, () => reply), 'x');
  assert.deepEqual(calls, [{ types: ['code', 'safety'] }]);
  assert.ok('reviews' in review);
  assert.deepEqual(review.reviews.map((item) => [item.type, item.approved]), [['code', true], ['safety', false]]);
  assert.equal(review.approved, false);
  assert.ok(review.findings.includes('[safety] CRITICAL: a.ts:2 injection.'));
});

test('all four types make two calls: code with safety, ui with ux', async () => {
  const calls: Call[] = [];
  const reply = (types: string[]) => types.map((type) => `## ${type}\nAPPROVE`).join('\n\n');
  const review = await reviewAll(['safety', 'ui', 'code', 'ux'], recording(calls, reply), 'x');
  assert.deepEqual(calls.map((call) => call.types.sort()).sort(), [['code', 'safety'], ['ui', 'ux']]);
  assert.ok('reviews' in review);
  assert.deepEqual(review.reviews.map((item) => item.type), ['safety', 'ui', 'code', 'ux']);
});

test('ui and ux never share a call with code even without evidence', async () => {
  const calls: Call[] = [];
  await reviewAll(['code', 'ui'], recording(calls, () => 'APPROVE'), 'x');
  assert.equal(calls.length, 2);
});

test('a grouped reply missing a section or its verdict line does not approve that type', async () => {
  const reply = '## code\nAPPROVE\n\n## ux\nlooks fine';
  const review = await reviewAll(['code', 'ux', 'safety', 'ui'], recording([], () => reply), 'x');
  assert.ok('reviews' in review);
  assert.deepEqual(review.reviews.map((item) => item.approved), [true, false, false, false]);
  assert.match(review.findings.join('\n'), /\[ux\] REQUEST CHANGES/);
  assert.match(review.findings.join('\n'), /\[safety\] REQUEST CHANGES: the reply has no "## safety" section/);
});

test('a failing call gives an error', async () => {
  const review = await reviewAll(['code', 'ui'], async (types) => (types.includes('ui') ? { error: 'down' } : { text: 'APPROVE' }), 'x');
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
  assert.match(joined, /"## code", "## safety"/);
  assert.equal(count(joined, 'SHAREDRULES'), 1);
});
