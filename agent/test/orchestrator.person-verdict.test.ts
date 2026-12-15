import assert from 'node:assert/strict';
import { test } from 'node:test';
import { CoderPool, codersOf } from '../coder-pool.ts';
import { Factory } from '../orchestrator.ts';
import type { PersonAnswer } from '../questions.ts';

Object.assign(process.env, { GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' });

const NO_PEERS = { plannerUrl: '', reviewerUrl: '', integratorUrl: '', judgeUrl: '', launcherUrl: '', codeRepo: '', observer: '', reviewMerge: 'advisory' as const };
const READY = { id: 'sb-1', status: 'ready', phases: {}, address: 'app', expiresAt: 0 };
const UNSURE = { verdict: 'unsure', passed: 2, failed: [], unsure: ['the button shows'] };

function check(factory: Factory) {
  Object.assign(factory, { tip: async () => 'c'.repeat(40), runSandbox: async () => READY, destroy: async () => {}, askJudge: async () => UNSURE });
  return (factory as unknown as { check: (f: string, c: string, s: string) => Promise<unknown> }).check('greet', 'commit', 'b'.repeat(40));
}

test('an unsure verdict still stops for a person when nobody can be asked', async () => {
  const factory = new Factory({ coders: new CoderPool([]), ...NO_PEERS }, 'run', () => {});
  assert.deepEqual(await check(factory), { outcome: 'Stopped at commit for a person: the judge could not decide on: the button shows.' });
});

test('an unsure verdict is handed back as undecided behaviours when a person can be asked', async () => {
  const factory = new Factory({ coders: new CoderPool([]), ...NO_PEERS }, 'run', () => {}, undefined, async () => undefined);
  assert.deepEqual(await check(factory), { undecided: ['the button shows'], passedCount: 2 });
});

// Delivers one feature with a stubbed coder, tip and checks: the first check is unsure, later ones pass.
async function deliverUnsure(answer: PersonAnswer | undefined) {
  const requests: string[] = [];
  const asked: unknown[] = [];
  const ask = async (_url: string, _id: string, request: string) => { requests.push(request); return 'done'; };
  const factory = new Factory({ coders: new CoderPool(codersOf(['http://localhost:1'])), ...NO_PEERS }, 'run', () => {}, ask as never, async (question) => { asked.push(question); return answer; });
  let commits = 0;
  let checks = 0;
  Object.assign(factory, {
    tip: async (branch: string) => (branch.startsWith('agents/') ? String(++commits).repeat(40).slice(0, 40) : 'f'.repeat(40)),
    check: async () => (++checks === 1 ? { undecided: ['the button shows'], passedCount: 2 } : { passed: 'Delivered it.' }),
    review: async () => ({ outcome: '', review: { ran: true, approved: true, findings: [] } }),
  });
  return { delivery: await factory.deliver('greet', 'brief'), requests, asked };
}

test('a person who answers pass delivers the commit as a judge pass would', async () => {
  const { delivery, asked } = await deliverUnsure({ verdict: 'pass' });
  assert.equal(delivery.delivered, true);
  assert.equal(delivery.rounds, 1);
  assert.match(delivery.text, /^Delivered agents\/coder-0\/greet at 1+: 2 acceptance scenarios pass\.$/);
  assert.deepEqual(asked, [{ feature: 'greet', commit: `agents/coder-0/greet at ${'1'.repeat(40)}`, scenarios: ['the button shows'] }]);
});

test('a person who answers fail sends the note to the coder and it counts a round', async () => {
  const { delivery, requests } = await deliverUnsure({ verdict: 'fail', note: 'the button is hidden' });
  assert.equal(requests.length, 2);
  assert.match(requests[1], /the button is hidden/);
  assert.equal(delivery.rounds, 2);
  assert.equal(delivery.delivered, true);
});

test('no answer stops with the unchanged report text', async () => {
  const { delivery } = await deliverUnsure(undefined);
  assert.equal(delivery.delivered, false);
  assert.equal(delivery.text, `Stopped at agents/coder-0/greet at ${'1'.repeat(40)} for a person: the judge could not decide on: the button shows.`);
});
