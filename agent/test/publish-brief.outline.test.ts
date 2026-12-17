import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { test } from 'node:test';

const TOKEN = 'factory-test-token';
process.env.FACTORY_TOKEN = TOKEN;
const { createServer } = await import('../service.ts');
const { checkOutline, publishBrief, waitingPlans } = await import('../publish-brief.ts');

const server = createServer((request, response) => publishBrief(request, response));
await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
test.after(() => {
  server.closeAllConnections();
  server.close();
});

const accepted: string[] = [];
waitingPlans.set('run', (_heading, text) => void accepted.push(text));

function outline(text: string): Promise<Response> {
  const headers = { 'x-factory-caller': 'planner-0', 'x-factory-token': TOKEN };
  return fetch(`${url}/plan/brief`, { method: 'POST', headers, body: JSON.stringify({ planId: 'run', heading: 'Outline', text }) });
}

test('checkOutline accepts none, shared dependencies and a diamond', () => {
  const features = [
    { name: 'a', dependsOn: [] },
    { name: 'b', dependsOn: ['a'] },
    { name: 'c', dependsOn: ['a'] },
    { name: 'd', dependsOn: ['b', 'c'] },
  ];
  assert.equal(checkOutline(features), undefined);
});

test('checkOutline names each unknown dependency with the feature that has it', () => {
  const text = checkOutline([
    { name: 'bar', dependsOn: ['foo'] },
    { name: 'qux', dependsOn: ['baz'] },
  ]);
  assert.equal(text, 'Outline refused: unknown dependencies: foo (in bar), baz (in qux). Every name in Depends on must be a feature listed in the outline; add the feature or remove the dependency.');
});

test('checkOutline names a two-feature cycle', () => {
  const text = checkOutline([
    { name: 'a', dependsOn: ['b'] },
    { name: 'b', dependsOn: ['a'] },
  ]);
  assert.equal(text, 'Outline refused: dependency cycle: a -> b -> a. Remove one of these dependencies so every feature can be delivered after its dependencies.');
});

test('checkOutline names only the features of a longer cycle, not the ones leading to it', () => {
  const text = checkOutline([
    { name: 'entry', dependsOn: ['a'] },
    { name: 'a', dependsOn: ['b'] },
    { name: 'b', dependsOn: ['c'] },
    { name: 'c', dependsOn: ['a'] },
  ]);
  assert.match(text ?? '', /dependency cycle: a -> b -> c -> a\./);
});

test('checkOutline refuses a feature that depends on itself', () => {
  assert.match(checkOutline([{ name: 'a', dependsOn: ['a'] }]) ?? '', /cycle: a -> a\./);
});

test('the route answers 400 for an unlisted dependency and hands nothing on', async () => {
  accepted.length = 0;
  const response = await outline('- bar — Depends on: foo');
  assert.equal(response.status, 400);
  const { error } = (await response.json()) as { error: string };
  assert.match(error, /unknown dependencies: foo \(in bar\)/);
  assert.deepEqual(accepted, []);
});

test('the route answers 400 for a cycle and hands nothing on', async () => {
  accepted.length = 0;
  const response = await outline('- a — Depends on: b\n- b — Depends on: a');
  assert.equal(response.status, 400);
  assert.match(((await response.json()) as { error: string }).error, /dependency cycle: a -> b -> a/);
  assert.deepEqual(accepted, []);
});

test('the route accepts a sound outline with shared dependencies', async () => {
  accepted.length = 0;
  const text = '- a — Depends on: none\n- b — Depends on: a\n- c — Depends on: a, b';
  assert.equal((await outline(text)).status, 204);
  assert.deepEqual(accepted, [text]);
});
