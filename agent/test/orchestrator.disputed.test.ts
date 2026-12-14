import assert from 'node:assert/strict';
import { test } from 'node:test';
import { CoderPool, codersOf } from '../coder-pool.ts';
import { Factory } from '../orchestrator.ts';
import type { PersonAnswer } from '../questions.ts';

const NO_PEERS = { plannerUrl: '', reviewerUrl: '', integratorUrl: '', judgeUrl: '', launcherUrl: '', codeRepo: '', observer: '', reviewMerge: 'advisory' as const };
const DISPUTED = ['CRITICAL: a.ts:1 maybe injection.', 'CRITICAL: b.ts:2 maybe leak.'];

// Delivers one feature in judge mode with stubbed coder, tip and checks: the first review is disputed, later ones approve.
async function deliverDisputed(answer: PersonAnswer | undefined) {
  const requests: string[] = [];
  const asked: unknown[] = [];
  const ask = async (_url: string, _id: string, request: string) => { requests.push(request); return 'done'; };
  const peers = { coders: new CoderPool(codersOf(['http://localhost:1'])), ...NO_PEERS, reviewMerge: 'judge' as const };
  const factory = new Factory(peers, 'run', () => {}, ask as never, async (question) => { asked.push(question); return answer; });
  let commits = 0;
  let reviews = 0;
  Object.assign(factory, {
    tip: async (branch: string) => (branch.startsWith('agents/') ? String(++commits).repeat(40).slice(0, 40) : 'f'.repeat(40)),
    check: async () => ({ passed: 'Delivered it.' }),
    review: async () => (++reviews === 1
      ? { outcome: '', review: { ran: true, approved: false, findings: [] }, disputed: DISPUTED }
      : { outcome: '', review: { ran: true, approved: true, findings: [] } }),
  });
  return { delivery: await factory.deliver('greet', 'brief'), requests, asked };
}

test('a disputed review asks a review question with the findings', async () => {
  const { asked } = await deliverDisputed({ verdict: 'pass' });
  assert.deepEqual(asked, [{ feature: 'greet', commit: `agents/coder-0/greet at ${'1'.repeat(40)}`, findings: DISPUTED }]);
});

test('a person who answers pass delivers the commit', async () => {
  const { delivery, requests } = await deliverDisputed({ verdict: 'pass' });
  assert.equal(delivery.delivered, true);
  assert.equal(delivery.rounds, 1);
  assert.equal(requests.length, 1);
});

test('a person who answers fail sends the note and every disputed finding to the coder, as one round', async () => {
  const { delivery, requests } = await deliverDisputed({ verdict: 'fail', note: 'validate the input' });
  assert.equal(requests.length, 2);
  assert.match(requests[1], /validate the input/);
  for (const finding of DISPUTED) assert.ok(requests[1].includes(finding));
  assert.equal(delivery.rounds, 2);
});

test('no answer stops with the exact review-dispute text', async () => {
  const { delivery } = await deliverDisputed(undefined);
  assert.equal(delivery.delivered, false);
  assert.equal(delivery.text, `Stopped at agents/coder-0/greet at ${'1'.repeat(40)} for a person: the reviews dispute: ${DISPUTED.join('; ')}.`);
});
