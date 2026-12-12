import assert from 'node:assert/strict';
import { test } from 'node:test';
import { CoderPool, codersOf, Factory } from '../orchestrator.ts';

const SHA = 'b'.repeat(40);
const HEAD = 'c'.repeat(40);
const NO_PEERS = { plannerUrl: '', reviewerUrl: '', integratorUrl: '', judgeUrl: '', launcherUrl: '', codeRepo: '', observer: '' };

// A factory whose build and checks pass and whose reviewer answers with `reviewer`.
function reviewedFactory(reviewer: () => unknown) {
  const logs: { event: string; fields: Record<string, unknown> }[] = [];
  const factory = new Factory({ coders: new CoderPool(codersOf(['http://localhost:1'])), ...NO_PEERS }, 'run', (event, fields) => {
    logs.push({ event, fields: fields as Record<string, unknown> });
  });
  const asked: string[] = [];
  let reviews = 0;
  Object.assign(factory, {
    ask: async (_url: string, _id: string, text: string) => {
      asked.push(text);
      return 'Pushed.';
    },
    tip: async (branch: string) => (branch === 'integration' ? HEAD : SHA),
    check: async () => ({ passed: 'Delivered: checks pass.' }),
    call: async () => {
      reviews += 1;
      return reviewer();
    },
  });
  return { factory, logs, asked, reviews: () => reviews };
}

test('a review that does not approve still delivers, with every finding blocking, and sends nothing back', async () => {
  const { factory, asked, reviews } = reviewedFactory(() => ({ approved: false, findings: [{ text: 'no limit', severity: 'CRITICAL' }] }));
  const delivery = await factory.deliver('greet', 'Greet.');
  assert.equal(delivery.delivered, true);
  assert.equal(delivery.rounds, 1);
  assert.equal(asked.length, 1);
  assert.equal(reviews(), 1);
  assert.deepEqual(await delivery.review, { ran: true, approved: false, findings: [{ text: 'no limit', severity: 'CRITICAL', blocking: true }] });
});

test('an approving review delivers with its findings not blocking, and none gives an empty list', async () => {
  const approved = await reviewedFactory(() => ({ approved: true, findings: [{ text: 'naming' }] })).factory.deliver('greet', 'Greet.');
  assert.deepEqual(await approved.review, { ran: true, approved: true, findings: [{ text: 'naming', blocking: false }] });
  const none = await reviewedFactory(() => ({ approved: false, findings: [] })).factory.deliver('greet', 'Greet.');
  assert.deepEqual(await none.review, { ran: true, approved: false, findings: [] });
});

test('a finding that already has a blocking field keeps it, and the marker is renamed', async () => {
  const { factory } = reviewedFactory(() => ({ approved: false, findings: [{ text: 'x', blocking: 'maybe' }] }));
  const delivery = await factory.deliver('greet', 'Greet.');
  assert.deepEqual(await delivery.review, { ran: true, approved: false, findings: [{ text: 'x', blocking: 'maybe', advisoryBlocking: true }] });
});

test('a reviewer that throws is logged and the commit is still delivered', async () => {
  const { factory, logs } = reviewedFactory(() => {
    throw new Error('reviewer down');
  });
  const delivery = await factory.deliver('greet', 'Greet.');
  assert.equal(delivery.delivered, true);
  assert.deepEqual(await delivery.review, { ran: false, error: 'reviewer down' });
  assert.equal(logs.find(({ event }) => event === 'review failed')?.fields.error, 'reviewer down');
});

test('an unusable review is a failed review, a thrown non-Error is stringified and the error is cut at 500 characters', async () => {
  const bad = await reviewedFactory(() => ({ error: 'the review model did not answer' })).factory.deliver('greet', 'Greet.');
  assert.deepEqual(await bad.review, { ran: false, error: 'the review model did not answer' });
  const odd = await reviewedFactory(() => {
    throw 'plain string';
  }).factory.deliver('greet', 'Greet.');
  assert.deepEqual(await odd.review, { ran: false, error: 'plain string' });
  const long = await reviewedFactory(() => {
    throw new Error('x'.repeat(900));
  }).factory.deliver('greet', 'Greet.');
  assert.equal(((await long.review) as { error: string }).error.length, 500);
});

test('a failed build is reworked and never reviewed', async () => {
  const { factory, reviews } = reviewedFactory(() => ({ approved: true, findings: [] }));
  Object.assign(factory, { check: async () => ({ feedback: 'build failed' }), tip: async (branch: string) => (branch === 'integration' ? HEAD : branch) });
  const delivery = await factory.deliver('greet', 'Greet.');
  assert.equal(delivery.delivered, false);
  assert.equal(delivery.review, undefined);
  assert.equal(reviews(), 0);
});
