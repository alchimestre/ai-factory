import assert from 'node:assert/strict';
import { test } from 'node:test';
import { CoderPool, codersOf } from '../coder-pool.ts';
import { Factory } from '../orchestrator.ts';

const SHA = 'b'.repeat(40);
const NO_PEERS = { plannerUrl: '', reviewerUrl: '', integratorUrl: '', judgeUrl: '', launcherUrl: '', codeRepo: '', observer: '', reviewMerge: 'advisory' as const };

function setup(reply: unknown, brief = 'B') {
  const events: Array<{ event: string; fields: Record<string, unknown> }> = [];
  const bodies: Array<Record<string, unknown>> = [];
  const factory = new Factory({ coders: new CoderPool(codersOf(['http://localhost:1'])), ...NO_PEERS }, 'run', (event, fields) => events.push({ event, fields: fields as Record<string, unknown> }));
  Object.assign(factory, {
    call: async (_base: string, _path: string, init: RequestInit) => {
      bodies.push(JSON.parse(String(init.body)));
      return reply;
    },
  });
  const review = (): Promise<{ outcome: string }> => (factory as unknown as { review(w: object, s: string, p: string): Promise<{ outcome: string }> }).review({ feature: 'greet', brief, scenarioSet: '' }, SHA, 'Passed.');
  return { events, bodies, review };
}

const REVIEWS = [
  { type: 'code', approved: true, findings: [] },
  { type: 'safety', approved: false, findings: ['CRITICAL: x'] },
];
const REPLY = { approved: false, findings: ['[safety] CRITICAL: x'], reviews: REVIEWS };

test('the review request asks for the types on the brief\'s Reviews line', async () => {
  const { bodies, review } = setup(REPLY, 'B\nReviews: code, ui');
  await review();
  assert.deepEqual(bodies[0].types, ['code', 'ui']);
});

test('the review request asks for code alone when the brief has no Reviews line', async () => {
  const { bodies, review } = setup(REPLY);
  await review();
  assert.deepEqual(bodies[0].types, ['code']);
});

test('the outcome text shows each type, its verdict and findings in order', async () => {
  const { review } = setup(REPLY);
  const { outcome } = await review();
  assert.match(outcome, /code: APPROVE[\s\S]*safety: REQUEST CHANGES\nCRITICAL: x/);
});

test('the reviewed event carries the reviews as returned', async () => {
  const { events, review } = setup(REPLY);
  await review();
  const reviewed = events.find((e) => e.event === 'reviewed');
  assert.deepEqual(reviewed?.fields.reviews, REVIEWS);
  assert.equal(reviewed?.fields.approved, false);
});

test('a response without reviews is advisory and reports an empty list', async () => {
  const { events, review } = setup({ approved: true, findings: [] });
  const { outcome } = await review();
  assert.match(outcome, /advisory\) approved/);
  assert.deepEqual(events.find((e) => e.event === 'reviewed')?.fields.reviews, []);
});

test('a reviewer error is reported as a failed review without throwing', async () => {
  const { review } = setup({ error: 'boom' });
  const { outcome } = await review();
  assert.match(outcome, /Code review failed.*boom/);
});
