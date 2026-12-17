import assert from 'node:assert/strict';
import { test } from 'node:test';
import { deliverPlan, type FeatureResult, type PlanDeps } from '../deliver-plan.ts';

const plan = '## a\nObjective A.\nDepends on: none\n\n## b\nObjective B.\nDepends on: a\n\n## c\nObjective C.\nDepends on: none\n\n## Assumptions\n- one\n';
const ok = (feature: string): FeatureResult => ({ text: `Delivered ${feature}`, isError: false, delivered: true, integrated: true, branch: `agents/x/${feature}`, sha: 'a'.repeat(40) });

test('waves are reported in order once their features settled, without holding back features', async () => {
  const events: string[] = [];
  const calls: unknown[][] = [];
  const gate = Promise.withResolvers<void>();
  const done = deliverPlan({
    designRequested: () => false,
    reply: Promise.resolve(plan),
    deliver: async (feature) => {
      events.push(`start ${feature}`);
      if (feature === 'c') await gate.promise;
      if (feature === 'b') gate.resolve();
      return ok(feature);
    },
    store: async () => {},
    waveSettled: async (wave, features, integrated, last) => {
      events.push(`wave ${wave}`);
      calls.push([wave, features, integrated, last]);
      return `text ${wave}`;
    },
  });
  const reply = await done;
  assert.deepEqual(calls, [[1, ['a', 'c'], ['a', 'b', 'c'], false], [2, ['b'], ['a', 'b', 'c'], true]]);
  assert.ok(events.indexOf('start b') < events.indexOf('wave 1'));
  assert.ok(events.indexOf('wave 1') < events.indexOf('wave 2'));
  assert.match(reply, /End-to-end:\ntext 1\n\ntext 2/);
});

test('the end-to-end section reads none without waveSettled or with empty texts', async () => {
  const base = { designRequested: () => false, reply: Promise.resolve(plan), deliver: async (f: string) => ok(f), store: async () => {} } satisfies PlanDeps;
  assert.match(await deliverPlan(base), /End-to-end:\nnone/);
  assert.match(await deliverPlan({ ...base, waveSettled: async () => '' }), /End-to-end:\nnone/);
});

test('a rejecting waveSettled changes no outcome and the reply still comes', async () => {
  const reply = await deliverPlan({
    designRequested: () => false,
    reply: Promise.resolve(plan),
    deliver: async (f) => ok(f),
    store: async () => {},
    waveSettled: () => Promise.reject(new Error('boom')),
  });
  assert.match(reply, /a: Delivered a/);
  assert.match(reply, /b: Delivered b/);
  assert.match(reply, /End-to-end:\nnone/);
});

test('without an Outline the plan features passed on are those of the reply', async () => {
  const seen: string[][] = [];
  await deliverPlan({
    designRequested: () => false,
    reply: Promise.resolve(plan),
    deliver: async (f) => ok(f),
    store: async () => {},
    waveSettled: async (_wave, _features, _integrated, _last, planFeatures) => {
      seen.push(planFeatures);
      return '';
    },
  });
  assert.ok(seen.length > 0);
  for (const features of seen) assert.deepEqual([...features].sort(), ['a', 'b', 'c']);
});

test('with an Outline the plan features include a feature whose brief never arrived', async () => {
  const seen: string[][] = [];
  await deliverPlan({
    designRequested: () => false,
    reply: Promise.resolve('## Assumptions\n- one\n'),
    subscribe: (accept) => {
      accept('Outline', '- a — Depends on: none\n- b — Depends on: none');
      return () => {};
    },
    brief: async (feature) => {
      if (feature === 'b') throw new Error('no brief');
      return '## a\nObjective A.\nDepends on: none';
    },
    deliver: async (f) => ok(f),
    store: async () => {},
    waveSettled: async (_wave, _features, _integrated, _last, planFeatures) => {
      seen.push(planFeatures);
      return '';
    },
  });
  assert.ok(seen.length > 0);
  for (const features of seen) assert.deepEqual([...features].sort(), ['a', 'b']);
});
