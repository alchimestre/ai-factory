import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { test } from 'node:test';
import { compile, type JsonSchema } from '@earendil-works/pi-schema';

const TOKEN = 'factory-test-token';
process.env.FACTORY_TOKEN = TOKEN;
// service.ts reads FACTORY_TOKEN when loaded, so everything that imports it is loaded after the variable is set.
const { createServer } = await import('../service.ts');
const { MAX_BRIEF_BODY_BYTES, outlinedPlans, publishBrief, publishSkeleton, waitingPlans, waitingSkeletons } = await import('../publish-brief.ts');
const { plannerExtension } = await import('../planner.ts');

const server = createServer((request, response) => publishBrief(request, response));
await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
test.after(() => {
  server.closeAllConnections();
  server.close();
});

const accepted: Array<[string, string]> = [];
waitingPlans.set('run', (heading, text) => void accepted.push([heading, text]));

function post(body: unknown, caller: string | null = 'planner-0'): Promise<Response> {
  const headers: Record<string, string> = caller ? { 'x-factory-caller': caller, 'x-factory-token': TOKEN } : {};
  return fetch(`${url}/plan/brief`, { method: 'POST', headers, body: typeof body === 'string' ? body : JSON.stringify(body) });
}

test('a planner publishes a section and gets 204', async () => {
  accepted.length = 0;
  const response = await post({ planId: 'run', heading: 'alpha', text: 'Objective.' });
  assert.equal(response.status, 204);
  assert.deepEqual(accepted, [['alpha', 'Objective.']]);
});

test('a caller that is not a planner gets 403 and an unauthenticated one 401, and nothing is recorded', async () => {
  accepted.length = 0;
  const body = { planId: 'run', heading: 'alpha', text: 'x' };
  assert.equal((await post(body, 'coder-0')).status, 403);
  assert.equal((await post(body, null)).status, 401);
  assert.deepEqual(accepted, []);
});

test('malformed JSON and missing, non-string or empty fields get 400', async () => {
  accepted.length = 0;
  const bodies = ['{nope', '[]', { heading: 'a', text: 'x' }, { planId: 'run', text: 'x' }, { planId: 'run', heading: 'a' }, { planId: 'run', heading: 'a', text: 3 }, { planId: 'run', heading: '', text: 'x' }, { planId: 'run', heading: 'a', text: '' }];
  for (const body of bodies) assert.equal((await post(body)).status, 400, JSON.stringify(body));
  assert.deepEqual(accepted, []);
});

test('an unknown plan id gets 404', async () => {
  assert.equal((await post({ planId: 'other', heading: 'a', text: 'x' })).status, 404);
});

test('a body over 256 KiB gets 413 and records nothing', async () => {
  accepted.length = 0;
  const response = await post({ planId: 'run', heading: 'a', text: 'x'.repeat(MAX_BRIEF_BODY_BYTES) });
  assert.equal(response.status, 413);
  assert.deepEqual(accepted, []);
});

test('an Outline whose only line names a sentence is refused with the line and the expected form', async () => {
  accepted.length = 0;
  const line = '- Let a defect name several lines — Depends on: none';
  const response = await post({ planId: 'run', heading: 'Outline', text: line });
  assert.equal(response.status, 400);
  const { error } = (await response.json()) as { error: string };
  assert.ok(error.includes(line));
  assert.ok(error.includes('- <feature-name> — Depends on: <comma-separated names | none>'));
  assert.deepEqual(accepted, []);
});

test('an Outline with one unreadable line among valid ones is refused and names that line', async () => {
  accepted.length = 0;
  const bad = '- Let a defect name several lines — Depends on: fix-login-redirect';
  const text = `- fix-login-redirect — Depends on: none\n${bad}`;
  const response = await post({ planId: 'run', heading: 'Outline', text });
  assert.equal(response.status, 400);
  assert.ok(((await response.json()) as { error: string }).error.includes(bad));
  assert.deepEqual(accepted, []);
});

test('an Outline with no Depends on line is refused as naming no feature', async () => {
  accepted.length = 0;
  const response = await post({ planId: 'run', heading: 'Outline', text: 'Just some prose.' });
  assert.equal(response.status, 400);
  assert.match(((await response.json()) as { error: string }).error, /no feature/);
  assert.deepEqual(accepted, []);
});

test('a refused Outline can be followed by a valid one under the same plan id, and only that one is handed on', async () => {
  accepted.length = 0;
  const bad = await post({ planId: 'run', heading: 'Outline', text: '- Let a defect name several lines — Depends on: none' });
  assert.equal(bad.status, 400);
  const text = '- fix-login-redirect — Depends on: none\n- add-audit-log — Depends on: fix-login-redirect';
  const good = await post({ planId: 'run', heading: 'Outline', text });
  assert.equal(good.status, 204);
  assert.deepEqual(accepted, [['Outline', text]]);
});

type Result = { output: { text: string }[]; isError: boolean };
const withPlanId = async () => ({ entries: async () => ({ items: [{ kind: 'input', model: [{ role: 'user', content: 'Build it\n\nPlan id: run' }] }] }) });
const noPlanId = async () => ({ entries: async () => ({ items: [{ kind: 'input', model: [{ role: 'user', content: 'Build it' }] }] }) });
const publishTool = (conversationOf: typeof withPlanId) => (plannerExtension(url, undefined, conversationOf as never) as unknown as { tools: { name: string; parameters?: unknown; execute: (args: object, api?: object, context?: object) => Promise<Result> }[] }).tools[0];

test('the publish_brief tool returns the status and body of a refusal of the route', async () => {
  // This process sends no caller headers, so the route refuses it: the tool reports that.
  const refused = await publishTool(withPlanId).execute({ heading: 'Outline', text: 'x' }, { conversationId: 'run' }, {});
  assert.equal(refused.isError, true);
  assert.match(refused.output[0].text, /^401 /);
});

test('the publish_brief schema has no planId', () => {
  assert.doesNotMatch(JSON.stringify(publishTool(withPlanId)), /plan.?id/i);
});

test('publish_brief refuses without a plan id in the conversation', async () => {
  const refused = await publishTool(noPlanId).execute({ heading: 'Outline', text: 'x' }, { conversationId: 'run' }, {});
  assert.equal(refused.isError, true);
  assert.equal(refused.output[0].text, 'no plan id in this conversation: reply with the brief instead');
});

const skeletonTool = (conversationOf: typeof withPlanId) => (plannerExtension(url, undefined, conversationOf as never) as unknown as { tools: { name: string; parameters: JsonSchema; execute: (args: object, api?: object, context?: object) => Promise<Result> }[] }).tools.find((tool) => tool.name === 'publish_skeleton')!;
test('the publish_skeleton schema bounds the files and their paths', () => {
  const schema = compile(skeletonTool(withPlanId).parameters);
  const file = (path: string) => ({ path, content: 'x' });
  const eleven = Array.from({ length: 11 }, (_, index) => file(`f${index}.js`));
  assert.equal(schema.check({ files: [file('server.js')] }), true);
  for (const files of [[], eleven, [file('/abs')], [file('a/../b')]]) {
    assert.equal(schema.check({ files }), false, JSON.stringify(files));
  }
});

test('a second skeleton post for the same plan gets 400 and the first files stand', async () => {
  const files = [{ path: 'server.js', content: 'listen(8080)' }];
  const received: unknown[] = [];
  outlinedPlans.add('run-twice');
  waitingSkeletons.set('run-twice', async (given) => void received.push(given));
  const route = createServer((request, response) => publishSkeleton(request, response));
  await new Promise<void>((resolve) => route.listen(0, '127.0.0.1', resolve));
  const send = (body: unknown) => fetch(`http://127.0.0.1:${(route.address() as AddressInfo).port}/plan/skeleton`, { method: 'POST', headers: { 'x-factory-caller': 'planner-0', 'x-factory-token': TOKEN }, body: JSON.stringify(body) });
  try {
    assert.equal((await send({ planId: 'run-twice', files })).status, 204);
    assert.equal((await send({ planId: 'run-twice', files: [{ path: 'other.js', content: 'x' }] })).status, 400);
    assert.equal(received.length, 1);
  } finally {
    outlinedPlans.delete('run-twice');
    waitingSkeletons.delete('run-twice');
    route.close();
  }
});


test('a skeleton that does not build gets 400 with the build log, and the fixed files can be published after it', async () => {
  const outcomes = ['The build phase failed. The end of its log:\n\nerror: no field named build_root', undefined];
  outlinedPlans.add('run-build');
  waitingSkeletons.set('run-build', async () => outcomes.shift());
  const route = createServer((request, response) => publishSkeleton(request, response));
  await new Promise<void>((resolve) => route.listen(0, '127.0.0.1', resolve));
  const send = () => fetch(`http://127.0.0.1:${(route.address() as AddressInfo).port}/plan/skeleton`, { method: 'POST', headers: { 'x-factory-caller': 'planner-0', 'x-factory-token': TOKEN }, body: JSON.stringify({ planId: 'run-build', files: [{ path: 'build.zig', content: 'x' }] }) });
  try {
    const refused = await send();
    assert.equal(refused.status, 400);
    assert.match(await refused.text(), /publish_skeleton again[\s\S]*no field named build_root/);
    assert.equal((await send()).status, 204);
  } finally {
    outlinedPlans.delete('run-build');
    waitingSkeletons.delete('run-build');
    route.close();
  }
});

test('publish_brief refuses the Shared skeleton heading and names publish_skeleton', async () => {
  const refused = await publishTool(withPlanId).execute({ heading: 'Shared skeleton', text: 'x' }, { conversationId: 'run' }, {});
  assert.equal(refused.isError, true);
  assert.match(refused.output[0].text, /publish_skeleton/);
});

test('publish_skeleton refuses no files, 11 files, an absolute path, a .. path and a missing plan id', async () => {
  const file = (path: string) => ({ path, content: 'x' });
  const eleven = Array.from({ length: 11 }, (_, index) => file(`f${index}.js`));
  for (const files of [[], eleven, [file('/abs')], [file('a/../b')]]) {
    const refused = await skeletonTool(withPlanId).execute({ files }, { conversationId: 'run' }, {});
    assert.equal(refused.isError, true, JSON.stringify(files));
  }
  const noPlan = await skeletonTool(noPlanId).execute({ files: [file('a.js')] }, { conversationId: 'run' }, {});
  assert.equal(noPlan.isError, true);
});

test('the skeleton route hands the files of a waiting plan on and refuses a bad body', async () => {
  const files = [{ path: 'server.js', content: 'listen(8080)' }];
  const received: unknown[] = [];
  outlinedPlans.delete('run');
  waitingSkeletons.set('run', async (given) => void received.push(given));
  const route = createServer((request, response) => publishSkeleton(request, response));
  await new Promise<void>((resolve) => route.listen(0, '127.0.0.1', resolve));
  const send = (body: unknown) => fetch(`http://127.0.0.1:${(route.address() as AddressInfo).port}/plan/skeleton`, { method: 'POST', headers: { 'x-factory-caller': 'planner-0', 'x-factory-token': TOKEN }, body: JSON.stringify(body) });
  try {
    assert.equal((await send({ planId: 'run', files })).status, 400);
    assert.deepEqual(received, []);
    outlinedPlans.add('run');
    assert.equal((await send({ planId: 'run', files })).status, 204);
    assert.deepEqual(received, [files]);
    assert.equal((await send({ planId: 'run', files: [] })).status, 400);
    assert.equal((await send({ planId: 'other', files })).status, 404);
  } finally {
    outlinedPlans.delete('run');
    route.closeAllConnections();
    route.close();
  }
});

test('Assumptions and Too large are refused until the Outline is accepted', async () => {
  accepted.length = 0;
  outlinedPlans.delete('run');
  const outline = '- alpha — Depends on: none';
  assert.equal((await post({ planId: 'run', heading: 'Assumptions', text: '- a' })).status, 400);
  assert.equal((await post({ planId: 'run', heading: 'Too large', text: '- a: why' })).status, 400);
  assert.equal(accepted.length, 0);
  assert.equal((await post({ planId: 'run', heading: 'Outline', text: outline })).status, 204);
  assert.equal((await post({ planId: 'run', heading: 'Assumptions', text: '- a' })).status, 204);
  assert.deepEqual(accepted.map(([heading]) => heading), ['Outline', 'Assumptions']);
  outlinedPlans.delete('run');
});

test('publish_brief refuses a feature heading and points at write_brief', async () => {
  const refused = await publishTool(withPlanId).execute({ heading: 'alpha', text: 'x' }, { conversationId: 'run' }, {});
  assert.equal(refused.isError, true);
  assert.equal(refused.output[0].text, 'publish feature briefs with write_brief');
});
