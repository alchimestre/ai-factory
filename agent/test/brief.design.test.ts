import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { briefFor, usesDesign } from '../brief.ts';
import { deliverPlan, type FeatureResult } from '../deliver-plan.ts';

const briefs = (text: string) => new Map([['alpha', text]]);
const ok = (feature: string): FeatureResult => ({ text: `Delivered ${feature}`, isError: false, delivered: true, integrated: true, branch: `b/${feature}`, sha: 'a'.repeat(40) });

test('the Design system line is replaced by the section body verbatim', () => {
  const result = briefFor(briefs('Objective.\nDesign system: yes\nScope: S'), 'alpha', undefined, '# Tokens\n- a');
  assert.deepEqual(result, { brief: 'Objective.\n# Tokens\n- a\nScope: S' });
});

test('the Shared skeleton line still works alone and together with the Design system line', () => {
  const skeleton = [{ path: 'server.js', content: 'SECRET' }, { path: 'package.json', content: '{}' }];
  const sentence = 'The shared files server.js, package.json exist on integration; never edit them.';
  assert.deepEqual(briefFor(briefs('A\nShared skeleton: yes'), 'alpha', skeleton), { brief: `A\n${sentence}` });
  assert.deepEqual(briefFor(briefs('A\n- Shared skeleton: yes\n- Design system: yes'), 'alpha', skeleton, 'DESIGN'), { brief: `A\n${sentence}\nDESIGN` });
});

test('usesDesign recognizes the line plain, as a list item and with stray spaces, and nothing else', () => {
  assert.equal(usesDesign('A\nDesign system: yes'), true);
  assert.equal(usesDesign('A\n-  Design system: yes  \nB'), true);
  assert.equal(usesDesign('A\nDesign system: yes please'), false);
  assert.equal(usesDesign('A\nNo design'), false);
});

test('a brief relying on a missing design system is refused with the feature named; others are not', () => {
  const refused = briefFor(briefs('A\nDesign system: yes'), 'alpha', [{ path: 'a', content: 'b' }]);
  assert.ok('error' in refused && refused.error.includes('alpha') && /Design system/.test(refused.error));
  assert.deepEqual(briefFor(briefs('A'), 'alpha'), { brief: 'A' });
});

function publishing() {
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

test('a brief with the Design system line waits for the section, even one published after the brief', async () => {
  const planner = publishing();
  const delivered: Record<string, string> = {};
  const done = deliverPlan({
    designRequested: () => true,
    reply: planner.reply,
    subscribe: planner.subscribe,
    deliver: async (feature, brief) => {
      delivered[feature] = brief;
      return ok(feature);
    },
    store: async () => {},
  });
  planner.publish('alpha', 'Objective.\nDesign system: yes');
  planner.publish('beta', 'Objective B.');
  await sleep(10);
  assert.deepEqual(Object.keys(delivered), ['beta']);
  planner.publish('Design system', 'DESIGN');
  await sleep(10);
  assert.match(delivered.alpha, /^DESIGN$/m);
  planner.release();
  await done;
});

test('a design system published after the reply ended is still used', async () => {
  const planner = publishing();
  const delivered: Record<string, string> = {};
  const done = deliverPlan({
    designRequested: () => true,
    reply: planner.reply,
    subscribe: planner.subscribe,
    deliver: async (feature, brief) => ((delivered[feature] = brief), ok(feature)),
    store: async () => {},
  });
  planner.publish('alpha', 'Objective.\nDesign system: yes');
  planner.release();
  await sleep(10);
  assert.deepEqual(delivered, {});
  planner.publish('Design system', 'DESIGN');
  await done;
  assert.match(delivered.alpha, /^DESIGN$/m);
});

test('a run whose design system never comes refuses the briefs that rely on it once the wait ends', async () => {
  const planner = publishing();
  const delivered: string[] = [];
  const done = deliverPlan({
    designRequested: () => true,
    reply: planner.reply,
    subscribe: planner.subscribe,
    deliver: async (feature) => (delivered.push(feature), ok(feature)),
    store: async () => {},
    designWaitMs: 10,
  });
  planner.publish('alpha', 'Objective.\nDesign system: yes');
  planner.publish('beta', 'Objective B.');
  planner.release();
  const text = await done;
  assert.deepEqual(delivered, ['beta']);
  assert.match(text, /alpha: The brief of alpha relies on the design system/);
});

test('a design nobody requested is refused at once, without waiting', async () => {
  const planner = publishing();
  const delivered: string[] = [];
  const done = deliverPlan({
    designRequested: () => false,
    reply: planner.reply,
    subscribe: planner.subscribe,
    deliver: async (feature) => (delivered.push(feature), ok(feature)),
    store: async () => {},
    designWaitMs: 60_000,
  });
  planner.publish('alpha', 'Objective.\nDesign system: yes');
  planner.release();
  const started = Date.now();
  const text = await done;
  assert.ok(Date.now() - started < 5_000);
  assert.deepEqual(delivered, []);
  assert.match(text, /alpha: The brief of alpha relies on the design system/);
});
