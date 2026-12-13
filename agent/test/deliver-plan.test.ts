import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { briefFor, storePlan } from '../brief.ts';
import { deliverPlan, type FeatureResult } from '../deliver-plan.ts';
import { parsePlan } from '../plan.ts';

const alpha = '## alpha\nObjective A.\nDepends on: none\n\n';
const beta = '## beta\nObjective B.\nDepends on: alpha\n\n';
const tail = '## Assumptions\n- one\n\n## Too large\n- big: and\n';

const ok = (feature: string): FeatureResult => ({
  text: `Delivered ${feature}`, isError: false, delivered: true, integrated: true, branch: `agents/coder-0/${feature}`, sha: 'a'.repeat(40),
});
const factoryFailure = (feature: string): FeatureResult => ({ text: `The factory failed, not the code: ${feature}`, isError: true, delivered: false, integrated: false });

async function* chunks(...parts: string[]) {
  yield* parts;
}

test('a feature with no dependency starts before the reply ends', async () => {
  let release = () => {};
  const held = new Promise<void>((resolve) => (release = resolve));
  let finished = false;
  async function* reply() {
    yield alpha;
    yield '## beta\n';
    await held;
    finished = true;
    yield 'Objective B.\nDepends on: alpha\n\n' + tail;
  }
  const startedBeforeEnd: string[] = [];
  const done = deliverPlan({
    designRequested: () => false,
    chunks: reply(),
    deliver: async (feature) => {
      if (!finished) startedBeforeEnd.push(feature);
      return ok(feature);
    },
    store: async () => {},
  });
  await sleep(20);
  assert.deepEqual(startedBeforeEnd, ['alpha']);
  release();
  await done;
});

// A planner stub: `publish` hands a section over while the reply is held; `release` lets the reply end.
function publishing() {
  let accept: (heading: string, text: string) => void = () => {};
  let release = () => {};
  const held = new Promise<void>((resolve) => (release = resolve));
  let replyEnded = false;
  return {
    publish: (heading: string, text: string) => accept(heading, text),
    release,
    ended: () => replyEnded,
    subscribe: (callback: typeof accept) => {
      accept = callback;
      return () => {};
    },
    chunks: (async function* () {
      await held;
      replyEnded = true;
      yield tail;
    })(),
  };
}

test('a published feature starts before the reply ends, one whose dependency is not integrated does not', async () => {
  const planner = publishing();
  const startedBeforeEnd: string[] = [];
  const done = deliverPlan({
    designRequested: () => false,
    chunks: planner.chunks,
    subscribe: planner.subscribe,
    deliver: async (feature) => {
      if (!planner.ended()) startedBeforeEnd.push(feature);
      if (feature === 'alpha') await sleep(40);
      return ok(feature);
    },
    store: async () => {},
  });
  planner.publish('alpha', 'Objective A.\nDepends on: none');
  planner.publish('beta', 'Objective B.\nDepends on: alpha');
  await sleep(10);
  assert.deepEqual(startedBeforeEnd, ['alpha']);
  await sleep(80);
  planner.release();
  await done;
  assert.deepEqual(startedBeforeEnd, ['alpha', 'beta']);
});

test('a published brief that relies on the skeleton waits for the skeleton section', async () => {
  const planner = publishing();
  const briefs: Record<string, string> = {};
  const done = deliverPlan({
    designRequested: () => false,
    chunks: planner.chunks,
    subscribe: planner.subscribe,
    deliver: async (feature, brief) => {
      briefs[feature] = brief;
      return ok(feature);
    },
    store: async () => {},
  });
  planner.publish('alpha', 'Objective A.\nShared skeleton: yes');
  await sleep(10);
  assert.deepEqual(briefs, {});
  planner.publish('Shared skeleton', 'SKELETON');
  await sleep(10);
  assert.match(briefs.alpha, /SKELETON/);
  planner.release();
  await done;
});

test('the stored plan is the union: published sections win, unpublished reply sections are added', async () => {
  const stored: string[] = [];
  let accept: (heading: string, text: string) => void = () => {};
  const text = await deliverPlan({
    designRequested: () => false,
    chunks: (async function* () {
      accept('alpha', 'Published A.\nDepends on: none');
      accept('alpha', 'Second A.');
      await sleep(10);
      yield '## alpha\nReply A.\n\n## beta\nReply B.\nDepends on: alpha\n\n' + tail;
    })(),
    subscribe: (callback) => {
      accept = callback;
      return () => {};
    },
    deliver: async (feature) => ok(feature),
    store: async (plan) => void stored.push(plan),
  });
  const [plan] = stored;
  assert.equal(parsePlan(plan).get('alpha'), 'Published A.\nDepends on: none');
  assert.equal(parsePlan(plan).get('beta'), 'Reply B.\nDepends on: alpha');
  assert.match(text, /Assumptions:\n- one\n/);
  assert.match(text, /^beta: agents\/coder-0\/beta /m);
});

test('a dependent feature starts only after its dependency is integrated', async () => {
  const log: string[] = [];
  let finishAlpha = () => {};
  const done = deliverPlan({
    designRequested: () => false,
    chunks: chunks(alpha + beta + tail),
    deliver: async (feature) => {
      log.push(`start ${feature}`);
      if (feature === 'alpha') await new Promise<void>((resolve) => (finishAlpha = resolve));
      log.push(`end ${feature}`);
      return ok(feature);
    },
    store: async () => {},
  });
  await sleep(20);
  assert.deepEqual(log, ['start alpha']);
  finishAlpha();
  await done;
  assert.deepEqual(log, ['start alpha', 'end alpha', 'start beta', 'end beta']);
});

test('a dependent of a failed feature never starts and is reported blocked', async () => {
  const started: string[] = [];
  const gamma = '## gamma\nObjective C.\nDepends on: beta\n\n';
  const text = await deliverPlan({
    designRequested: () => false,
    chunks: chunks(alpha + beta + gamma + tail),
    deliver: async (feature) => {
      started.push(feature);
      return factoryFailure(feature);
    },
    store: async () => {},
  });
  assert.deepEqual(started, ['alpha']);
  assert.match(text, /^beta: blocked by alpha$/m);
  assert.match(text, /^gamma: blocked by beta$/m);
});

test('a dependency missing from the plan blocks the feature', async () => {
  const started: string[] = [];
  const text = await deliverPlan({
    designRequested: () => false,
    chunks: chunks('## orphan\nObjective.\nDepends on: ghost\n\n', tail),
    deliver: async (feature) => {
      started.push(feature);
      return ok(feature);
    },
    store: async () => {},
  });
  assert.deepEqual(started, []);
  assert.match(text, /^orphan: blocked by ghost$/m);
});

test('a stream that fails after two complete sections stores both briefs, and deliver_feature finds them', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'plan-store-'));
  const plans = { briefs: new Map<string, Map<string, string>>(), skeletons: new Map<string, string>(), file: (run: string) => join(dir, `${run}.md`) };
  async function* broken() {
    yield alpha + beta + '## gamma\nObjecti';
    throw new Error('stream broke');
  }
  await assert.rejects(
    deliverPlan({ designRequested: () => false, chunks: broken(), deliver: async (feature) => ok(feature), store: (plan, ended) => storePlan(plans, 'run', plan, ended) }),
    /stream broke/,
  );
  assert.deepEqual([...plans.briefs.get('run')!.keys()], ['alpha', 'beta']);
  assert.ok('brief' in briefFor(plans.briefs.get('run'), 'beta'));
  assert.ok('error' in briefFor(plans.briefs.get('run'), 'gamma'));
  assert.deepEqual([...parsePlan(await readFile(plans.file('run'), 'utf8')).keys()], ['alpha', 'beta']);
});

test('the result lists branches, assumptions and too-large entries, and the finished plan is stored', async () => {
  const stored: string[] = [];
  const text = await deliverPlan({
    designRequested: () => false,
    chunks: chunks(alpha, beta, tail),
    deliver: async (feature) => ok(feature),
    store: async (plan) => void stored.push(plan),
  });
  assert.deepEqual(stored, [alpha + beta + tail]);
  assert.match(text, new RegExp(`^alpha: agents/coder-0/alpha ${'a'.repeat(40)}$`, 'm'));
  assert.match(text, /Assumptions:\n- one\n/);
  assert.match(text, /Too large:\n- big: and$/);
});
