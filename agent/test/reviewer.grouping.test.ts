import assert from 'node:assert/strict';
import test from 'node:test';
import { instructionsFor, parseReviewModels, reviewAll } from '../reviewer.ts';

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

test('a type with its own model gets its own call, and reviews keep request order', async () => {
  const calls: Call[] = [];
  const review = await reviewAll(['safety', 'code'], (type) => (type === 'safety' ? 'X' : 'default'), recording(calls, (spec) => (spec === 'X' ? 'REQUEST CHANGES' : 'APPROVE')), 'x');
  assert.deepEqual(calls.map((call) => call.spec).sort(), ['X', 'default']);
  assert.ok('reviews' in review);
  assert.deepEqual(review.reviews.map((item) => [item.type, item.approved]), [['safety', false], ['code', true]]);
});

test('a grouped reply missing a section or its verdict line does not approve that type', async () => {
  const reply = '## code\nAPPROVE\n\n## ux\nlooks fine';
  const review = await reviewAll(['code', 'ux', 'safety'], () => 'default', recording([], () => reply), 'x');
  assert.ok('reviews' in review);
  assert.deepEqual(review.reviews.map((item) => item.approved), [true, false, false]);
  assert.match(review.findings.join('\n'), /\[ux\] REQUEST CHANGES/);
  assert.match(review.findings.join('\n'), /\[safety\] REQUEST CHANGES: the reply has no "## safety" section/);
});

test('a failing call gives an error', async () => {
  const review = await reviewAll(['code', 'safety'], (type) => type, async (spec) => (spec === 'safety' ? { error: 'down' } : { text: 'APPROVE' }), 'x');
  assert.ok('error' in review);
});

test('grouped instructions join the prompts and ask for one section per type', () => {
  const prompts = { code: 'CODEPROMPT', ux: 'UX', ui: 'UI', safety: 'SAFETYPROMPT' };
  assert.equal(instructionsFor(['code'], prompts), 'CODEPROMPT');
  const joined = instructionsFor(['code', 'safety'], prompts);
  assert.match(joined, /CODEPROMPT[\s\S]*SAFETYPROMPT/);
  assert.match(joined, /"## code", "## safety"/);
});

test('REVIEW_MODELS is optional and must be a JSON object of known types to spec strings', () => {
  assert.deepEqual(parseReviewModels(undefined), {});
  assert.deepEqual(parseReviewModels('{"safety":"anthropic/x:low"}'), { safety: 'anthropic/x:low' });
  assert.throws(() => parseReviewModels('nope'), /not valid JSON/);
  assert.throws(() => parseReviewModels('[]'), /JSON object/);
  assert.throws(() => parseReviewModels('{"bogus":"a/b"}'), /bogus/);
  assert.throws(() => parseReviewModels('{"code":3}'), /code/);
});
