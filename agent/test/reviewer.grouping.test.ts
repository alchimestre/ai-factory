import assert from 'node:assert/strict';
import test from 'node:test';
import { instructionsFor, reviewAll } from '../reviewer.ts';

type Call = { spec: string; types: string[] };
const recording = (calls: Call[], text: (spec: string, types: string[]) => string) => async (spec: string, types: string[]) => {
  calls.push({ spec, types });
  return { text: text(spec, types) };
};

test('types on the same model share one call and its sections become one review each', async () => {
  const calls: Call[] = [];
  const reply = '## code\nNIT: a.ts:1 name.\nAPPROVE\n\n## safety\nCRITICAL: a.ts:2 injection.\nREQUEST CHANGES';
  const review = await reviewAll(['code', 'safety'], () => 'default', recording(calls, () => reply), 'x');
  assert.deepEqual(calls, [{ spec: 'default', types: ['code', 'safety'] }]);
  assert.ok('reviews' in review);
  assert.deepEqual(review.reviews.map((item) => [item.type, item.approved]), [['code', true], ['safety', false]]);
  assert.equal(review.approved, false);
  assert.ok(review.findings.includes('[safety] CRITICAL: a.ts:2 injection.'));
});

test('all four types make two calls on the reviewer model: code with safety, ui with ux', async () => {
  const calls: Call[] = [];
  const reply = (_spec: string, types: string[]) => types.map((type) => `## ${type}\nAPPROVE`).join('\n\n');
  const review = await reviewAll(['safety', 'ui', 'code', 'ux'], () => 'default', recording(calls, reply), 'x');
  assert.deepEqual(calls.map((call) => call.spec), ['default', 'default']);
  assert.deepEqual(calls.map((call) => call.types.sort()).sort(), [['code', 'safety'], ['ui', 'ux']]);
  assert.ok('reviews' in review);
  assert.deepEqual(review.reviews.map((item) => item.type), ['safety', 'ui', 'code', 'ux']);
});

test('ui and ux never share a call with code even without evidence', async () => {
  const calls: Call[] = [];
  await reviewAll(['code', 'ui'], () => 'default', recording(calls, () => 'APPROVE'), 'x');
  assert.equal(calls.length, 2);
});

test('a grouped reply missing a section or its verdict line does not approve that type', async () => {
  const reply = '## code\nAPPROVE\n\n## ux\nlooks fine';
  const review = await reviewAll(['code', 'ux', 'safety', 'ui'], () => 'default', recording([], () => reply), 'x');
  assert.ok('reviews' in review);
  assert.deepEqual(review.reviews.map((item) => item.approved), [true, false, false, false]);
  assert.match(review.findings.join('\n'), /\[ux\] REQUEST CHANGES/);
  assert.match(review.findings.join('\n'), /\[safety\] REQUEST CHANGES: the reply has no "## safety" section/);
});

test('a failing call gives an error', async () => {
  const review = await reviewAll(['code', 'ui'], () => 'default', async (_spec, types) => (types.includes('ui') ? { error: 'down' } : { text: 'APPROVE' }), 'x');
  assert.ok('error' in review);
});

test('grouped instructions join the prompts and ask for one section per type', () => {
  const prompts = { code: 'CODEPROMPT', ux: 'UX', ui: 'UI', safety: 'SAFETYPROMPT' };
  assert.equal(instructionsFor(['code'], prompts), 'CODEPROMPT');
  const joined = instructionsFor(['code', 'safety'], prompts);
  assert.match(joined, /CODEPROMPT[\s\S]*SAFETYPROMPT/);
  assert.match(joined, /"## code", "## safety"/);
});

