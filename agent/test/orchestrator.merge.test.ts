import assert from 'node:assert/strict';
import { test } from 'node:test';
import { CoderPool, codersOf, Factory } from '../orchestrator.ts';
import type { ReviewMerge } from '../reviewer.ts';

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

const CRITICAL = { approved: false, merge: 'rule', findings: ['[code] NIT: a.ts:1 name.', '[safety] CRITICAL: a.ts:2 injection.', '[safety] REQUIRED: a.ts:3 no test.', '[safety] REQUEST CHANGES'] };
const CLEAN = { approved: true, merge: 'rule', findings: ['[code] NIT: a.ts:1 name.', '[code] APPROVE'] };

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

test('rule sends a CRITICAL review back with only the CRITICAL and REQUIRED lines, then delivers a clean one in round two', async () => {
  const { factory, asked, reviews } = setup('rule', [CRITICAL, CLEAN]);
  const delivery = await factory.deliver('greet', 'Greet.');
  assert.equal(delivery.delivered, true);
  assert.equal(delivery.rounds, 2);
  assert.equal(reviews(), 2);
  assert.match(asked[1], /\[safety\] CRITICAL: a.ts:2 injection\.\n\[safety\] REQUIRED: a.ts:3 no test\./);
  assert.doesNotMatch(asked[1], /NIT|REQUEST CHANGES/);
  assert.equal((await delivery.review)?.ran, true);
});

test('rule approves a review without a CRITICAL line, even when the reviewer did not approve', async () => {
  const { factory, asked } = setup('rule', [{ approved: false, findings: ['[code] REQUIRED: a.ts:1 x.', '[code] REQUEST CHANGES'] }]);
  const delivery = await factory.deliver('greet', 'Greet.');
  assert.equal(delivery.delivered, true);
  assert.equal(asked.length, 1);
});

test('rule blocks on bulleted, bold and numbered CRITICAL lines but not on a CRITICAL mentioned inside another label', async () => {
  for (const line of ['[code] - **CRITICAL:** a.ts:1 x.', '[code] 1. CRITICAL: a.ts:1 x.']) {
    const { factory, asked } = setup('rule', [{ approved: true, findings: [line] }, CLEAN]);
    assert.equal((await factory.deliver('greet', 'Greet.')).rounds, 2);
    assert.match(asked[1], /CRITICAL/);
  }
  for (const line of ['[code] NIT: this is not CRITICAL: really', '[code] OPTIONAL: consider CRITICAL paths']) {
    const { factory, asked } = setup('rule', [{ approved: false, findings: [line] }]);
    assert.equal((await factory.deliver('greet', 'Greet.')).rounds, 1);
    assert.equal(asked.length, 1);
  }
});

test('rule feedback is never empty: with no REQUIRED line beyond the blocking ones it still names the findings', async () => {
  const { factory, asked } = setup('rule', [{ approved: true, findings: ['[code] CRITICAL: a.ts:1 x.'] }, CLEAN]);
  await factory.deliver('greet', 'Greet.');
  assert.match(asked[1], /\[code\] CRITICAL: a.ts:1 x\./);
});

test('rule fails the feature at the round limit, like any other rework', async () => {
  const { factory, asked } = setup('rule', [CRITICAL]);
  const delivery = await factory.deliver('greet', 'Greet.');
  assert.equal(delivery.delivered, false);
  assert.equal(delivery.rounds, 3);
  assert.equal(asked.length, 3);
  assert.match(delivery.text, /Not delivered after 3 rounds[\s\S]*CRITICAL: a.ts:2/);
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

test('a review that fails to run does not block in rule or judge mode', async () => {
  for (const mode of ['rule', 'judge'] as const) {
    const { factory, asked } = setup(mode, [{ error: 'the review model did not answer' }]);
    const delivery = await factory.deliver('greet', 'Greet.');
    assert.equal(delivery.delivered, true);
    assert.equal(asked.length, 1);
    assert.deepEqual(await delivery.review, { ran: false, error: 'the review model did not answer' });
  }
});
