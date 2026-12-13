import assert from 'node:assert/strict';
import { test } from 'node:test';
import { CoderPool, codersOf, Factory } from '../orchestrator.ts';
import { type ReviewMerge, reviewWith } from '../reviewer.ts';

const SHA = 'b'.repeat(40);
const HEAD = 'c'.repeat(40);
const NO_PEERS = { plannerUrl: '', reviewerUrl: '', integratorUrl: '', judgeUrl: '', launcherUrl: '', codeRepo: '', observer: '' };

// A factory whose build passes and whose reviewer answers with each of `replies` in turn; every coder round pushes a new commit.
function setup(reviewMerge: ReviewMerge | undefined, replies: unknown[]) {
  const factory = new Factory({ coders: new CoderPool(codersOf(['http://localhost:1'])), ...NO_PEERS, reviewMerge }, 'run', () => {});
  const asked: string[] = [];
  let reviews = 0;
  Object.assign(factory, {
    ask: async (_url: string, _id: string, text: string) => {
      asked.push(text);
      return 'Pushed.';
    },
    tip: async (branch: string) => (branch === 'integration' ? HEAD : `${SHA.slice(0, 39)}${asked.length}`),
    check: async () => ({ passed: 'Delivered: checks pass.' }),
    call: async () => replies[Math.min(reviews++, replies.length - 1)],
  });
  return { factory, asked, reviews: () => reviews };
}

const CRITICAL = { approved: false, merge: 'advisory', findings: ['[code] NIT: a.ts:1 name.', '[safety] CRITICAL: a.ts:2 injection.', '[safety] REQUIRED: a.ts:3 no test.', '[safety] REQUEST CHANGES'] };

test('advisory ignores a CRITICAL finding: one round, delivered, and the answer is not waited on', async () => {
  for (const mode of [undefined, 'advisory' as const]) {
    const { factory, asked } = setup(mode, [{ ...CRITICAL, merge: 'advisory' }]);
    const delivery = await factory.deliver('greet', 'Greet.');
    assert.equal(delivery.delivered, true);
    assert.equal(delivery.rounds, 1);
    assert.equal(asked.length, 1);
  }
  const never = setup('advisory', []);
  Object.assign(never.factory, { call: () => new Promise(() => {}) });
  assert.equal((await never.factory.deliver('greet', 'Greet.')).delivered, true);
});

test('judge sends REQUEST CHANGES back with judged.findings and delivers on APPROVE', async () => {
  const changes = { approved: true, merge: 'judge', findings: ['[code] APPROVE'], judged: { approved: false, findings: 'CRITICAL: a.ts:2 injection.\nREQUEST CHANGES' } };
  const approve = { approved: false, merge: 'judge', findings: ['[code] CRITICAL: x'], judged: { approved: true, findings: 'APPROVE' } };
  const { factory, asked } = setup('judge', [changes, approve]);
  const delivery = await factory.deliver('greet', 'Greet.');
  assert.equal(delivery.delivered, true);
  assert.equal(delivery.rounds, 2);
  assert.match(asked[1], /CRITICAL: a.ts:2 injection\.\nREQUEST CHANGES/);
});

test('judge does not approve when the reviewer answers without judged, and stops at the round limit', async () => {
  const { factory } = setup('judge', [{ approved: true, merge: 'judge', findings: [] }]);
  const delivery = await factory.deliver('greet', 'Greet.');
  assert.equal(delivery.delivered, false);
  assert.equal(delivery.rounds, 3);
});

// The real reviewer logic in judge mode behind the orchestrator's review call.
async function judgeDelivery(ask: () => Promise<{ text: string } | { error: string }>, judge: () => Promise<{ text: string } | { error: string }>) {
  const { factory, asked } = setup('judge', []);
  Object.assign(factory, { call: () => reviewWith(['code'], { specOf: () => 'm', merge: 'judge' }, ask, judge, 'x') });
  const delivery = await factory.deliver('greet', 'Greet.');
  return { delivery, asked };
}

test('a failing review judge delivers with the review-did-not-run note and no rework round', async () => {
  const { delivery, asked } = await judgeDelivery(async () => ({ text: 'APPROVE' }), async () => ({ error: 'judge down' }));
  assert.equal(delivery.delivered, true);
  assert.equal(delivery.rounds, 1);
  assert.equal(asked.length, 1);
  const review = await delivery.review;
  assert.ok(review);
  assert.equal(review.ran, false);
  assert.match('error' in review ? String(review.error) : '', /judge down/);
});

test('failing type reviews in judge mode deliver with the review-did-not-run note and no rework round', async () => {
  const { delivery, asked } = await judgeDelivery(async () => { throw new Error('model exploded'); }, async () => ({ text: 'APPROVE' }));
  assert.equal(delivery.delivered, true);
  assert.equal(delivery.rounds, 1);
  assert.equal(asked.length, 1);
  const review = await delivery.review;
  assert.ok(review);
  assert.equal(review.ran, false);
  assert.match('error' in review ? String(review.error) : '', /model exploded/);
});

test('a review that fails to run does not block in judge mode', async () => {
  for (const mode of ['judge'] as const) {
    const { factory, asked } = setup(mode, [{ error: 'the review model did not answer' }]);
    const delivery = await factory.deliver('greet', 'Greet.');
    assert.equal(delivery.delivered, true);
    assert.equal(asked.length, 1);
    assert.deepEqual(await delivery.review, { ran: false, error: 'the review model did not answer' });
  }
});
