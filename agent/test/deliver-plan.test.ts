import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { deliverPlan, type FeatureResult } from '../deliver-plan.ts';
import { parsePlan } from '../plan.ts';

const alpha = '## alpha\nObjective A.\nDepends on: none\n\n';
const beta = '## beta\nObjective B.\nDepends on: alpha\n\n';
const tail = '## Assumptions\n- one\n\n## Too large\n- big: and\n';

const ok = (feature: string): FeatureResult => ({
  text: `Delivered ${feature}`, isError: false, delivered: true, integrated: true, branch: `agents/coder-0/${feature}`, sha: 'a'.repeat(40),
});
const factoryFailure = (feature: string): FeatureResult => ({ text: `The factory failed, not the code: ${feature}`, isError: true, delivered: false, integrated: false });

test('no feature of the reply starts before the reply arrives, and then all do', async () => {
  let release = () => {};
  const held = new Promise<void>((resolve) => (release = resolve));
  let finished = false;
  const startedBeforeEnd: string[] = [];
  const started: string[] = [];
  const done = deliverPlan({
    designRequested: () => false,
    reply: held.then(() => {
      finished = true;
      return alpha + beta + tail;
    }),
    deliver: async (feature) => {
      if (!finished) startedBeforeEnd.push(feature);
      started.push(feature);
      return ok(feature);
    },
    store: async () => {},
  });
  await sleep(20);
  assert.deepEqual(started, []);
  release();
  await done;
  assert.deepEqual(startedBeforeEnd, []);
  assert.deepEqual(started, ['alpha', 'beta']);
});

// A planner stub: `publish` hands a section over while the reply is held; `release` lets the reply end.
function publishing() {
  let accept: (heading: string, text: string) => void = () => {};
  let release = () => {};
  let failReply: (error: unknown) => void = () => {};
  const held = new Promise<void>((resolve, reject) => {
    release = resolve;
    failReply = reject;
  });
  let replyEnded = false;
  return {
    publish: (heading: string, text: string) => accept(heading, text),
    release,
    fail: (error: unknown) => failReply(error),
    ended: () => replyEnded,
    subscribe: (callback: typeof accept) => {
      accept = callback;
      return () => {};
    },
    reply: held.then(() => {
      replyEnded = true;
      return tail;
    }),
  };
}

test('a published feature starts before the reply ends, one whose dependency is not integrated does not', async () => {
  const planner = publishing();
  const startedBeforeEnd: string[] = [];
  const done = deliverPlan({
    designRequested: () => false,
    reply: planner.reply,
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

// Skeleton files handed over like the planner does, with the calls the installer and the deliveries make in order.
function skeletonDeps(planner: ReturnType<typeof publishing>, install: (files: unknown[]) => Promise<void>, calls: string[], check?: (files: { path: string; content: string }[]) => string | undefined) {
  let accept: (files: { path: string; content: string }[]) => Promise<string | undefined> = async () => undefined;
  return {
    publishFiles: (files: { path: string; content: string }[]) => accept(files),
    deps: {
      designRequested: () => false,
      reply: planner.reply,
      subscribe: planner.subscribe,
      subscribeSkeleton: (callback: typeof accept) => {
        accept = callback;
        return () => {};
      },
      ...(check && {
        checkSkeleton: async (files: { path: string; content: string }[]) => {
          calls.push('check');
          return check(files);
        },
      }),
      installSkeleton: async (files: unknown[]) => {
        calls.push('install');
        await install(files);
      },
      deliver: async (feature: string, brief: string) => {
        calls.push(`deliver ${feature}: ${brief}`);
        return ok(feature);
      },
      store: async () => {},
    },
  };
}

test('a published brief that relies on the skeleton waits for the files, which are installed before it starts', async () => {
  const planner = publishing();
  const calls: string[] = [];
  const { deps, publishFiles } = skeletonDeps(planner, () => sleep(20), calls);
  const done = deliverPlan(deps);
  planner.publish('alpha', 'Objective A.\nShared skeleton: yes');
  await sleep(10);
  assert.deepEqual(calls, []);
  publishFiles([{ path: 'server.js', content: 'X' }]);
  await sleep(5);
  assert.deepEqual(calls, ['install']);
  await sleep(40);
  assert.deepEqual(calls, ['install', 'deliver alpha: Objective A.\nThe shared files server.js exist on integration; never edit them.']);
  planner.release();
  await done;
});

test('a skeleton that fails its build check is refused with the feedback and installs nothing; the fixed files are installed', async () => {
  const planner = publishing();
  const calls: string[] = [];
  const { deps, publishFiles } = skeletonDeps(planner, async () => {}, calls, ([file]) => (file.content === 'broken' ? 'The build phase failed.' : undefined));
  const done = deliverPlan(deps);
  assert.equal(await publishFiles([{ path: 'server.js', content: 'broken' }]), 'The build phase failed.');
  assert.deepEqual(calls, ['check']);
  assert.equal(await publishFiles([{ path: 'server.js', content: 'fixed' }]), undefined);
  assert.deepEqual(calls, ['check', 'check', 'install']);
  planner.release();
  await done;
});

test('when the skeleton cannot be installed no feature starts and the error is reported', async () => {
  const planner = publishing();
  const calls: string[] = [];
  const { deps, publishFiles } = skeletonDeps(planner, async () => {
    throw new Error('integrator down');
  }, calls);
  const done = deliverPlan(deps);
  publishFiles([{ path: 'server.js', content: 'X' }]);
  planner.publish('alpha', 'Objective A.\nShared skeleton: yes');
  planner.release();
  const text = await done;
  assert.deepEqual(calls, ['install']);
  assert.match(text, /integrator down/);
});

const NO_FILES = 'the plan published no skeleton files; nothing was delivered';
const reliant = '## Outline\n- alpha\n\n## alpha\nObjective A.\nShared skeleton: yes\n\n' + tail;

function rebrief(answer: (attempt: number) => Promise<string>, withBrief = true) {
  const asks: { feature: string; outline: string; attempt: number }[] = [];
  const delivered: string[] = [];
  const run = () => deliverPlan({
    designRequested: () => false,
    reply: Promise.resolve(reliant),
    ...(withBrief && { brief: async (feature: string, outline: string, attempt: number) => {
      asks.push({ feature, outline, attempt });
      return answer(attempt);
    } }),
    deliver: async (feature, brief) => {
      delivered.push(brief);
      return ok(feature);
    },
    store: async () => {},
  });
  return { asks, delivered, run };
}

test('without a skeleton a brief relying on one is asked again once, and a corrected brief is delivered', async () => {
  const { asks, delivered, run } = rebrief(async () => '## alpha\nFixed A.');
  const text = await run();
  assert.equal(asks.length, 1);
  assert.equal(asks[0].feature, 'alpha');
  assert.ok(asks[0].outline.endsWith('\nThis plan has no shared skeleton: set sharedSkeleton to false.'));
  assert.ok(asks[0].attempt > 1);
  assert.deepEqual(delivered, ['Fixed A.']);
  assert.match(text, /^alpha: Delivered alpha/m);
});

test('a re-asked brief that still relies on the skeleton fails the feature', async () => {
  const { asks, delivered, run } = rebrief(async () => 'Again.\nShared skeleton: yes');
  const text = await run();
  assert.equal(asks.length, 1);
  assert.deepEqual(delivered, []);
  assert.ok(text.includes(NO_FILES));
});

test('a re-ask that rejects fails the feature', async () => {
  const { asks, delivered, run } = rebrief(() => Promise.reject(new Error('down')));
  const text = await run();
  assert.equal(asks.length, 1);
  assert.deepEqual(delivered, []);
  assert.ok(text.includes(NO_FILES));
});

test('without io.brief a brief relying on the skeleton fails as before', async () => {
  const { delivered, run } = rebrief(async () => 'x', false);
  const text = await run();
  assert.deepEqual(delivered, []);
  assert.ok(text.includes(NO_FILES));
});

test('a brief without the skeleton line is not asked again', async () => {
  const asks: number[] = [];
  await deliverPlan({
    designRequested: () => false,
    reply: Promise.resolve(alpha + tail),
    brief: async () => {
      asks.push(1);
      return 'x';
    },
    deliver: async (feature) => ok(feature),
    store: async () => {},
  });
  assert.deepEqual(asks, []);
});

test('the stored plan is the union: published sections win, unpublished reply sections are added', async () => {
  const stored: string[] = [];
  let accept: (heading: string, text: string) => void = () => {};
  const text = await deliverPlan({
    designRequested: () => false,
    reply: (async () => {
      await sleep(1);
      accept('alpha', 'Published A.\nDepends on: none');
      accept('alpha', 'Second A.');
      await sleep(10);
      return '## alpha\nReply A.\n\n## beta\nReply B.\nDepends on: alpha\n\n' + tail;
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
    reply: Promise.resolve(alpha + beta + tail),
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
    reply: Promise.resolve(alpha + beta + gamma + tail),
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
    reply: Promise.resolve('## orphan\nObjective.\nDepends on: ghost\n\n' + tail),
    deliver: async (feature) => {
      started.push(feature);
      return ok(feature);
    },
    store: async () => {},
  });
  assert.deepEqual(started, []);
  assert.match(text, /^orphan: blocked by ghost$/m);
});

test('the reply rejects: the failure is reported and nothing is delivered or stored', async () => {
  const delivered: string[] = [];
  const stored: string[] = [];
  await assert.rejects(
    deliverPlan({
      designRequested: () => false,
      reply: Promise.reject(new Error('reply broke')),
      deliver: async (feature) => (delivered.push(feature), ok(feature)),
      store: async (plan) => void stored.push(plan),
    }),
    /reply broke/,
  );
  assert.deepEqual(delivered, []);
  assert.deepEqual(stored, []);
});

test('a reply that fails after a feature started reports its late result and names the planner error once', async () => {
  const planner = publishing();
  let finish = () => {};
  const late = new Promise<void>((resolve) => (finish = resolve));
  let returned = false;
  const done = deliverPlan({
    designRequested: () => false,
    reply: planner.reply,
    subscribe: planner.subscribe,
    deliver: async (feature) => {
      await late;
      return ok(feature);
    },
    store: async () => {},
  }).then((text) => {
    returned = true;
    return text;
  });
  planner.publish('alpha', 'Objective A.\nDepends on: none\n');
  planner.fail(new Error('planner broke'));
  await sleep(20);
  assert.equal(returned, false);
  finish();
  const text = await done;
  assert.match(text, /^alpha: Delivered alpha$/m);
  assert.equal(text.split('planner broke').length, 2);
  assert.match(text, /^planner failed: planner broke$/m);
});

test('the result lists branches, assumptions and too-large entries, and the finished plan is stored', async () => {
  const stored: string[] = [];
  const text = await deliverPlan({
    designRequested: () => false,
    reply: Promise.resolve(alpha + beta + tail),
    deliver: async (feature) => ok(feature),
    store: async (plan) => void stored.push(plan),
  });
  assert.deepEqual(stored, [alpha + beta + tail]);
  assert.match(text, new RegExp(`^alpha: agents/coder-0/alpha ${'a'.repeat(40)}$`, 'm'));
  assert.match(text, /Assumptions:\n- one\n/);
  assert.match(text, /Too large:\n- big: and\n\nReport:\n/);
});
