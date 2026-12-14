import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { deliverPlan, type FeatureResult } from '../deliver-plan.ts';
import { dependenciesOf, parseOutline } from '../plan.ts';

const OUTLINE = '- alpha — Depends on: none\n- beta — Depends on: alpha\n- gamma — Depends on: none\n\nContracts: GET /x';
const ok = (feature: string): FeatureResult => ({
  text: `Delivered ${feature}`, isError: false, delivered: true, integrated: true, branch: `agents/coder-0/${feature}`, sha: 'a'.repeat(40),
});

// A planner stub that publishes the outline, then ends its reply.
function planner() {
  let accept: (heading: string, text: string) => void = () => {};
  let release = () => {};
  const held = new Promise<void>((resolve) => (release = resolve));
  return {
    publish: (heading: string, text: string) => accept(heading, text),
    release,
    subscribe: (callback: typeof accept) => {
      accept = callback;
      return () => {};
    },
    reply: held.then(() => '## Assumptions\n- one\n'),
  };
}

test('parseOutline reads names and dependencies and skips other lines', () => {
  const text = '  -  alpha  —  Depends on:  none \n\nContracts here\n- beta — Depends on: alpha,  `gamma` \n- broken line\n* gamma — depends on: None';
  assert.deepEqual(parseOutline(text), [
    { name: 'alpha', dependsOn: [] },
    { name: 'beta', dependsOn: ['alpha', 'gamma'] },
    { name: 'gamma', dependsOn: [] },
  ]);
  assert.deepEqual(parseOutline(''), []);
  assert.deepEqual(parseOutline('nothing useful'), []);
});

test('an outline and dependenciesOf read the same Depends on value the same way', () => {
  for (const value of ['none', ' None ', 'a,  b', '`a`, **b**']) {
    assert.deepEqual(parseOutline(`- x — Depends on: ${value}`)[0].dependsOn, dependenciesOf(`Depends on: ${value}`), value);
  }
});

test('an outline line with an empty entry or trailing text is skipped', () => {
  for (const value of ['a, , b', ' , ', 'alpha and gamma', 'alpha (later)']) {
    assert.deepEqual(parseOutline(`- x — Depends on: ${value}`), [], value);
  }
});

test('every brief is requested before any resolves, and each feature starts when its brief and dependencies are ready', async () => {
  const p = planner();
  const requests: string[] = [];
  const resolvers = new Map<string, (brief: string) => void>();
  const started: string[] = [];
  const done = deliverPlan({
    reply: p.reply,
    subscribe: p.subscribe,
    designRequested: () => false,
    brief: (feature, outline) => {
      assert.equal(outline, OUTLINE);
      requests.push(feature);
      return new Promise((resolve) => resolvers.set(feature, resolve));
    },
    deliver: async (feature) => {
      started.push(feature);
      return ok(feature);
    },
    store: async () => {},
  });
  p.publish('Outline', OUTLINE);
  assert.deepEqual(requests, ['alpha', 'beta', 'gamma']);
  resolvers.get('beta')?.('Objective B.');
  await sleep(10);
  assert.deepEqual(started, []);
  resolvers.get('alpha')?.('Objective A.');
  await sleep(20);
  assert.deepEqual(started, ['alpha', 'beta']);
  resolvers.get('gamma')?.('Objective C.');
  p.release();
  const text = await done;
  assert.deepEqual(started.sort(), ['alpha', 'beta', 'gamma']);
  assert.match(text, /gamma: Delivered gamma/);
});

test('a failed brief request is retried once and then proceeds', async () => {
  const p = planner();
  const attempts: number[] = [];
  const done = deliverPlan({
    reply: p.reply,
    subscribe: p.subscribe,
    designRequested: () => false,
    brief: async (feature, _outline, attempt) => {
      if (feature === 'alpha') {
        attempts.push(attempt);
        if (attempt === 0) throw new Error('boom');
      }
      return `Objective ${feature}.`;
    },
    deliver: async (feature) => ok(feature),
    store: async () => {},
  });
  p.publish('Outline', OUTLINE);
  p.release();
  const text = await done;
  assert.deepEqual(attempts, [0, 1]);
  assert.match(text, /alpha: Delivered alpha/);
});

test('a feature whose brief fails twice is not delivered, with the error, and the others are', async () => {
  const p = planner();
  let calls = 0;
  const delivered: string[] = [];
  const done = deliverPlan({
    reply: p.reply,
    subscribe: p.subscribe,
    designRequested: () => false,
    brief: async (feature) => {
      if (feature === 'alpha') {
        calls++;
        throw new Error('planner down');
      }
      return `Objective ${feature}.`;
    },
    deliver: async (feature) => {
      delivered.push(feature);
      return ok(feature);
    },
    store: async () => {},
  });
  p.publish('Outline', OUTLINE);
  p.release();
  const text = await done;
  assert.equal(calls, 2);
  assert.match(text, /alpha: Not delivered: .*planner down/);
  assert.match(text, /beta: blocked by alpha/);
  assert.deepEqual(delivered.sort(), ['gamma']);
});

test('an outline without features changes nothing', async () => {
  const p = planner();
  let asked = false;
  const done = deliverPlan({
    reply: p.reply,
    subscribe: p.subscribe,
    designRequested: () => false,
    brief: async () => {
      asked = true;
      return '';
    },
    deliver: async (feature) => ok(feature),
    store: async () => {},
  });
  p.publish('Outline', 'no list here');
  p.release();
  await done;
  assert.equal(asked, false);
});
