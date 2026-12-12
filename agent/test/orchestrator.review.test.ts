import assert from 'node:assert/strict';
import { test } from 'node:test';
import { CoderPool, codersOf, collectReviews, Factory, reviewLines, type ReviewOutcome } from '../orchestrator.ts';

const SHA = 'b'.repeat(40);
const HEAD = 'c'.repeat(40);
const NO_PEERS = { plannerUrl: '', reviewerUrl: '', integratorUrl: '', judgeUrl: '', launcherUrl: '', codeRepo: '', observer: '' };

// A factory whose build and checks pass and whose review is `review`.
function factoryWith(review: () => unknown) {
  const factory = new Factory({ coders: new CoderPool(codersOf(['http://localhost:1'])), ...NO_PEERS }, 'run', () => {});
  Object.assign(factory, {
    ask: async () => 'Pushed.',
    tip: async (branch: string) => (branch === 'integration' ? HEAD : SHA),
    check: async () => ({ passed: 'Delivered: checks pass.' }),
    review,
  });
  return factory;
}

const ran = (text: string): ReviewOutcome => ({ ran: true, approved: true, findings: [{ text, blocking: false }] });

test('a review that never settles does not hold back the delivery, and does not change it', async () => {
  const delivery = await factoryWith(() => new Promise(() => {})).deliver('greet', 'Greet.');
  assert.equal(delivery.delivered, true);
  assert.equal(delivery.text, 'Delivered: checks pass.');
  assert.equal(delivery.sha, SHA);
});

test('a review that rejects or throws synchronously still delivers and resolves to a review that did not run', async () => {
  const rejecting = await factoryWith(async () => { throw new Error('reviewer down'); }).deliver('greet', 'Greet.');
  assert.equal(rejecting.delivered, true);
  assert.deepEqual(await rejecting.review, { ran: false, error: 'reviewer down' });
  const throwing = await factoryWith(() => { throw new Error('sync boom'); }).deliver('greet', 'Greet.');
  assert.equal(throwing.delivered, true);
  assert.deepEqual(await throwing.review, { ran: false, error: 'sync boom' });
});

test('the report holds every review, and waits for one that settles after the others', async () => {
  let finishC!: (outcome: ReviewOutcome) => void;
  const pending = new Map<string, Promise<ReviewOutcome>>([
    ['a', Promise.resolve(ran('a findings'))],
    ['b', Promise.reject(new Error('b broke'))],
    ['c', new Promise<ReviewOutcome>((resolve) => { finishC = resolve; })],
  ]);
  let written = false;
  const report = collectReviews(pending, 5_000).then((outcomes) => {
    written = true;
    return outcomes;
  });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(written, false);
  finishC(ran('c findings'));
  const lines = reviewLines(await report);
  assert.equal(written, true);
  assert.match(lines[0], /^- a: approved; findings: a findings$/);
  assert.equal(lines[1], '- b: the review did not run: b broke');
  assert.match(lines[2], /^- c: approved; findings: c findings$/);
});

test('a review still unsettled at the bound is reported as timed out and the others keep their findings', async () => {
  const pending = new Map<string, Promise<ReviewOutcome>>([
    ['a', Promise.resolve(ran('a findings'))],
    ['stuck', new Promise<ReviewOutcome>(() => {})],
  ]);
  const outcomes = await collectReviews(pending, 20);
  assert.deepEqual(outcomes.get('a'), ran('a findings'));
  const stuck = outcomes.get('stuck');
  assert.equal(stuck?.ran, false);
  assert.match((stuck as { error: string }).error, /timed out/);
});
