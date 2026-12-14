import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { CoderPool, codersOf } from '../coder-pool.ts';
import { Factory, orchestratorExtension } from '../orchestrator.ts';
import type { PersonAnswer } from '../questions.ts';

const NO_PEERS = { plannerUrl: '', reviewerUrl: '', integratorUrl: '', judgeUrl: '', launcherUrl: '', codeRepo: '', observer: '', reviewMerge: 'advisory' as const };
const REWORK = { feedback: 'Your branch conflicts with integration.', startFrom: 'agents/coder-1/greet' };
const DISPUTED = ['CRITICAL: a.ts:1 maybe injection.'];

// A rework delivery with stubbed coder and tip; `person` is the callback, `stubs` replace Factory methods.
async function rework(person: ((question: unknown) => Promise<PersonAnswer | undefined>) | undefined, stubs: object, reviewMerge: 'advisory' | 'judge' = 'advisory') {
  const ask = async () => 'done';
  const factory = new Factory({ coders: new CoderPool(codersOf(['http://localhost:1'])), ...NO_PEERS, reviewMerge }, 'run-rework', () => {}, ask as never, person as never);
  Object.assign(factory, {
    tip: async (branch: string) => (branch.startsWith('agents/') ? '1'.repeat(40) : 'f'.repeat(40)),
    ...stubs,
  });
  return factory.deliver('greet', 'brief', 'greet', REWORK);
}

test('a rework with an unsure verdict asks the person once with the feature question', async () => {
  const asked: unknown[] = [];
  const delivery = await rework(async (question) => { asked.push(question); return { verdict: 'pass' }; }, {
    check: async () => ({ undecided: ['the button shows'], passedCount: 2 }),
    review: async () => ({ outcome: '', review: { ran: true, approved: true, findings: [] } }),
  });
  assert.deepEqual(asked, [{ feature: 'greet', commit: `agents/coder-0/greet at ${'1'.repeat(40)}`, scenarios: ['the button shows'] }]);
  assert.equal(delivery.delivered, true);
});

test('a rework whose review judge disputes a CRITICAL finding opens a question', async () => {
  const asked: unknown[] = [];
  const delivery = await rework(async (question) => { asked.push(question); return { verdict: 'pass' }; }, {
    check: async () => ({ passed: 'Delivered it.' }),
    review: async () => ({ outcome: '', review: { ran: true, approved: false, findings: [] }, disputed: DISPUTED }),
  }, 'judge');
  assert.deepEqual(asked, [{ feature: 'greet', commit: `agents/coder-0/greet at ${'1'.repeat(40)}`, findings: DISPUTED }]);
  assert.equal(delivery.delivered, true);
});

test('a rework with no person callback still stops, asking nobody', async () => {
  const delivery = await rework(undefined, {
    check: async () => ({ undecided: ['the button shows'], passedCount: 2 }),
  });
  assert.equal(delivery.delivered, false);
  assert.match(delivery.text, /^Stopped at agents\/coder-0\/greet at 1+ for a person/);
});

test('a review that rejects does not change the delivery and leaves no unhandled rejection', async () => {
  const unhandled: unknown[] = [];
  const record = (reason: unknown) => unhandled.push(reason);
  process.on('unhandledRejection', record);
  try {
    const delivery = await rework(async () => undefined, {
      check: async () => ({ passed: 'Delivered it.' }),
      review: async () => { throw new Error('review exploded'); },
    });
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(delivery.delivered, true);
    assert.deepEqual(await delivery.review, { ran: false, error: 'review exploded' });
    assert.deepEqual(unhandled, []);
  } finally {
    process.off('unhandledRejection', record);
  }
});

test('the factory built for a merge-conflict rework gets the same person callback as the first delivery', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'rework-person-'));
  mkdirSync(join(dir, 'plans'));
  writeFileSync(join(dir, 'plans', 'run.md'), '## greet\nBrief of greet');
  const callbacks: unknown[] = [];
  const original = { deliver: Factory.prototype.deliver, merge: Factory.prototype.merge };
  let merges = 0;
  Object.assign(Factory.prototype, {
    async deliver(this: { askPerson?: unknown }) {
      callbacks.push(this.askPerson);
      return { delivered: true, rounds: 1, text: 'ok', branch: 'agents/coder-0/greet', sha: 'a'.repeat(40) };
    },
    async merge() {
      return { lines: ['merged'], rework: ++merges === 1 ? { greet: 'conflict' } : {}, integrated: merges === 1 ? [] : ['greet'] };
    },
  });
  try {
    const extension = orchestratorExtension({ coders: new CoderPool([]), ...NO_PEERS }, () => {}, 1_000, (async () => '') as never, dir) as unknown as { tools: { name: string; execute: (args: object, api: object, context?: object) => Promise<unknown> }[] };
    const tool = extension.tools.find((candidate) => candidate.name === 'deliver_feature')!;
    await tool.execute({ feature: 'greet' }, { conversationId: 'run', taskId: 'run' }, {});
  } finally {
    Object.assign(Factory.prototype, original);
    rmSync(dir, { recursive: true, force: true });
  }
  assert.equal(callbacks.length, 2);
  assert.equal(typeof callbacks[0], 'function');
  assert.equal(callbacks[1], callbacks[0]);
});
