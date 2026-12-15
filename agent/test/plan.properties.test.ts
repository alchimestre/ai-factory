import assert from 'node:assert/strict';
import { test } from 'node:test';
import fc from 'fast-check';
import { deliverPlan, type FeatureResult } from '../deliver-plan.ts';
import { parseOutline } from '../plan.ts';

const MAX_FEATURES = 8;
const RUNS = 200;
const featureName = fc.stringMatching(/^[a-z][a-z0-9]{0,5}$/);

// A plan: unique feature names, each depending on any of the others, so cycles and self-dependencies occur.
const plans = fc.uniqueArray(featureName, { minLength: 1, maxLength: MAX_FEATURES }).chain((names) => fc.record({
  names: fc.constant(names),
  dependsOn: fc.tuple(...names.map(() => fc.subarray(names))),
  succeeds: fc.tuple(...names.map(() => fc.boolean())),
}));

const outlineLine = (name: string, dependsOn: string[]) => `- ${name} — Depends on: ${dependsOn.length ? dependsOn.join(', ') : 'none'}`;
const planText = (names: string[], dependsOn: string[][]) => names.map((name, index) => `## ${name}\nObjective.\nDepends on: ${dependsOn[index].length ? dependsOn[index].join(', ') : 'none'}\n`).join('\n');

test('an outline written from any plan reads back as the same plan', () => {
  fc.assert(fc.property(plans, ({ names, dependsOn }) => {
    const text = names.map((name, index) => outlineLine(name, dependsOn[index])).join('\n');
    assert.deepEqual(parseOutline(text), names.map((name, index) => ({ name, dependsOn: dependsOn[index] })));
  }), { numRuns: RUNS });
});

test('parseOutline never throws and names each feature once, whatever the text', () => {
  fc.assert(fc.property(fc.string({ maxLength: 400 }), (text) => {
    const names = parseOutline(text).map((feature) => feature.name);
    assert.equal(new Set(names).size, names.length);
  }), { numRuns: RUNS });
});

test('deliver_plan delivers a feature at most once, only after every dependency was delivered, and settles each exactly once', async () => {
  await fc.assert(fc.asyncProperty(plans, async ({ names, dependsOn, succeeds }) => {
    const depsOf = new Map(names.map((name, index) => [name, dependsOn[index]]));
    const succeedsOf = new Map(names.map((name, index) => [name, succeeds[index]]));
    const events: string[] = [];
    const settled: string[] = [];
    await deliverPlan({
      designRequested: () => false,
      reply: Promise.resolve(planText(names, dependsOn)),
      store: async () => {},
      deliver: async (feature): Promise<FeatureResult> => {
        events.push(`start ${feature}`);
        await Promise.resolve();
        const ok = succeedsOf.get(feature) as boolean;
        events.push(`${ok ? 'ok' : 'fail'} ${feature}`);
        return { text: feature, isError: false, delivered: ok, integrated: ok };
      },
      settled: (feature) => settled.push(feature),
    });
    const started = events.filter((event) => event.startsWith('start ')).map((event) => event.slice('start '.length));
    assert.equal(new Set(started).size, started.length, 'a feature was delivered twice');
    assert.deepEqual([...settled].sort(), [...names].sort());
    for (const feature of started) {
      for (const dependency of depsOf.get(feature) ?? []) {
        const finishedAt = events.indexOf(`ok ${dependency}`);
        assert.ok(finishedAt !== -1 && finishedAt < events.indexOf(`start ${feature}`), `${feature} started before ${dependency} was delivered`);
      }
    }
  }), { numRuns: RUNS });
});
