import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { test } from 'node:test';

const TOKEN = 'factory-test-token';
process.env.FACTORY_TOKEN = TOKEN;
const { createServer } = await import('../service.ts');
const { askPerson, questionsRoute } = await import('../questions.ts');

const server = createServer(async (request, response) => {
  if (!(await questionsRoute(request, response))) response.writeHead(404).end();
});
await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
test.after(() => {
  server.closeAllConnections();
  server.close();
});

function call(method: string, path: string, body?: unknown): Promise<Response> {
  const headers = { 'x-factory-caller': 'operator-0', 'x-factory-token': TOKEN };
  return fetch(`${url}${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
}

async function listed(): Promise<Record<string, unknown>[]> {
  return ((await (await call('GET', '/questions')).json()) as { questions: Record<string, unknown>[] }).questions;
}

test('a review question lists kind review and its findings, with no scenarios', async () => {
  const findings = ['CRITICAL: a.ts:1 maybe injection.', 'CRITICAL: b.ts:2 maybe leak.'];
  const waiting = askPerson({ feature: 'cart', commit: 'agents/coder-0/cart at abc', findings }, 60_000);
  const [question] = await listed();
  assert.equal(question.kind, 'review');
  assert.deepEqual(question.findings, findings);
  assert.ok(!('scenarios' in question));
  assert.equal((await call('POST', `/questions/${question.id}`, { verdict: 'fail', note: 'fix it' })).status, 200);
  assert.deepEqual(await waiting, { verdict: 'fail', note: 'fix it' });
});

test('a judge question lists kind judge and its scenarios', async () => {
  const waiting = askPerson({ feature: 'cart', commit: 'abc', scenarios: ['adds'] }, 60_000);
  const [question] = await listed();
  assert.equal(question.kind, 'judge');
  assert.deepEqual(question.scenarios, ['adds']);
  assert.ok(!('findings' in question));
  await call('POST', `/questions/${question.id}`, { verdict: 'pass' });
  await waiting;
});
