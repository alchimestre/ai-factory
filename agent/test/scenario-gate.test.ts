import assert from 'node:assert/strict';
import { test } from 'node:test';
import { deliverPlan, type FeatureResult, type PlanDeps } from '../deliver-plan.ts';
import { MAX_SCENARIO_FEATURES, isStringArray, missingFeatures, scenarioRequest } from '../judge.ts';

const plan = '## a\nObjective A.\nDepends on: none\n\n## b\nObjective B.\nDepends on: none\n\n## c\nObjective C.\nDepends on: b\n\n## Assumptions\n- one\n';
const ok = (feature: string): FeatureResult => ({ text: `Delivered ${feature}`, isError: false, delivered: true, integrated: true, branch: `agents/x/${feature}`, sha: 'a'.repeat(40) });

function run(scenariosMissing: PlanDeps['scenariosMissing']) {
  const started: string[] = [];
  const asked: string[][] = [];
  const settled = new Map<string, string>();
  const done = deliverPlan({
    designRequested: () => false,
    reply: Promise.resolve(plan),
    deliver: async (feature) => {
      started.push(feature);
      return ok(feature);
    },
    store: async () => {},
    scenariosMissing: scenariosMissing && ((features) => {
      assert.deepEqual(started, []);
      asked.push(features);
      return scenariosMissing(features);
    }),
    settled: (feature, result) => settled.set(feature, result.text),
  });
  return { done, started, asked, settled };
}

test('a feature without scenarios is refused while others have them, and its dependent is blocked', async () => {
  const { done, started, asked, settled } = run(async () => ['b']);
  await done;
  assert.deepEqual(asked, [['a', 'b', 'c']]);
  assert.deepEqual(started, ['a']);
  assert.equal(settled.get('b'), 'Not started: the judge has no acceptance scenarios for b.');
  assert.equal(settled.get('c'), 'Not started: blocked by b.');
});

test('nothing is refused when every feature lacks scenarios', async () => {
  const { done, started } = run(async (features) => features);
  await done;
  assert.deepEqual(started.sort(), ['a', 'b', 'c']);
});

test('every feature starts when the check rejects', async () => {
  const { done, started } = run(async () => {
    throw new Error('judge down');
  });
  await done;
  assert.deepEqual(started.sort(), ['a', 'b', 'c']);
});

test('every feature starts when the check throws at once', async () => {
  const { done, started } = run(() => {
    throw new Error('boom');
  });
  await done;
  assert.deepEqual(started.sort(), ['a', 'b', 'c']);
});

test('without a check every feature starts', async () => {
  const { done, started } = run(undefined);
  await done;
  assert.deepEqual(started.sort(), ['a', 'b', 'c']);
});

test('with an outline the check is called once, when the outline is accepted, before any feature starts', async () => {
  let accept: (heading: string, text: string) => void = () => {};
  const started: string[] = [];
  const asked: string[][] = [];
  const settled = new Map<string, string>();
  const done = deliverPlan({
    designRequested: () => false,
    reply: new Promise<string>((resolve) => setTimeout(() => resolve('## Assumptions\n- one\n'), 30)),
    subscribe: (callback) => {
      accept = callback;
      return () => {};
    },
    brief: async (feature) => `Objective ${feature}.\nDepends on: ${feature === 'c' ? 'b' : 'none'}`,
    scenariosMissing: async (features) => {
      assert.deepEqual(started, []);
      asked.push(features);
      return ['b'];
    },
    deliver: async (feature) => {
      started.push(feature);
      return ok(feature);
    },
    store: async () => {},
    settled: (feature, result) => settled.set(feature, result.text),
  });
  accept('Outline', '- a — Depends on: none\n- b — Depends on: none\n- c — Depends on: b\n');
  await done;
  assert.deepEqual(asked, [['a', 'b', 'c']]);
  assert.deepEqual(started, ['a']);
  assert.equal(settled.get('b'), 'Not started: the judge has no acceptance scenarios for b.');
});

test('missingFeatures lists the features without scenarios in input order, and any invalid name', async () => {
  const has = async (feature: string) => feature === 'a';
  assert.deepEqual(await missingFeatures(['b', 'a', '../x', 'c'], has), ['b', '../x', 'c']);
});

test('scenarioRequest rejects null, non-object and malformed bodies', () => {
  for (const body of [null, 'x', 3, [], {}, { features: 'a' }, { features: [1] }]) assert.equal(typeof scenarioRequest(body), 'string');
  assert.deepEqual(scenarioRequest({ features: ['a', 'b'] }), ['a', 'b']);
});

test('scenarioRequest caps the number of features', () => {
  assert.ok(Array.isArray(scenarioRequest({ features: Array(MAX_SCENARIO_FEATURES).fill('a') })));
  assert.equal(typeof scenarioRequest({ features: Array(MAX_SCENARIO_FEATURES + 1).fill('a') }), 'string');
});

test('isStringArray accepts only arrays of strings', () => {
  assert.equal(isStringArray(['a']), true);
  assert.equal(isStringArray([]), true);
  assert.equal(isStringArray('a'), false);
  assert.equal(isStringArray([1]), false);
  assert.equal(isStringArray(undefined), false);
});
