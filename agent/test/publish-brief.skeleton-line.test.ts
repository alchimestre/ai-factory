import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { test } from 'node:test';

const TOKEN = 'factory-test-token';
process.env.FACTORY_TOKEN = TOKEN;
const { createServer } = await import('../service.ts');
const { outlinedPlans, publishBrief, publishSkeleton, waitingPlans, waitingSkeletons } = await import('../publish-brief.ts');

const server = createServer((request, response) => (request.url === '/plan/skeleton' ? publishSkeleton(request, response) : publishBrief(request, response)));
await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
test.after(() => {
  server.closeAllConnections();
  server.close();
});

const accepted: string[] = [];
const send = (path: string, body: unknown) => fetch(`${base}${path}`, { method: 'POST', headers: { 'x-factory-caller': 'planner-0', 'x-factory-token': TOKEN }, body: JSON.stringify(body) });
const brief = (planId: string, text: string) => send('/plan/brief', { planId, heading: 'alpha', text });
const marked = 'Objective.\nShared skeleton: yes\nScope: S';

for (const plan of ['sk-a', 'sk-b']) {
  waitingPlans.set(plan, (_heading, text) => void accepted.push(text));
  waitingSkeletons.set(plan, async () => undefined);
  outlinedPlans.add(plan);
}

test('a brief with the Shared skeleton line is refused before any skeleton, naming the fix, and is not stored', async () => {
  accepted.length = 0;
  const response = await brief('sk-a', marked);
  assert.equal(response.status, 400);
  const { error } = (await response.json()) as { error: string };
  assert.match(error, /publish_skeleton/);
  assert.match(error, /sharedSkeleton/);
  assert.deepEqual(accepted, []);
});

test('a brief without the line is accepted when the plan has no skeleton', async () => {
  accepted.length = 0;
  assert.equal((await brief('sk-a', 'Objective. Shared skeleton: yes is only mentioned here.')).status, 204);
  assert.equal(accepted.length, 1);
});

test('a brief answering a per-feature brief request, keyed by a brief id, is accepted with the Shared skeleton line', async () => {
  accepted.length = 0;
  waitingPlans.set('task-brief-alpha', (_heading, text) => void accepted.push(text));
  assert.equal((await brief('task-brief-alpha', marked)).status, 204);
  assert.deepEqual(accepted, [marked]);
});

test('a skeleton accepted for another plan does not let the brief through, its own plan does', async () => {
  accepted.length = 0;
  assert.equal((await send('/plan/skeleton', { planId: 'sk-b', files: [{ path: 'server.js', content: 'x' }] })).status, 204);
  assert.equal((await brief('sk-a', marked)).status, 400);
  assert.equal((await brief('sk-b', marked)).status, 204);
  assert.deepEqual(accepted, [marked]);
});
