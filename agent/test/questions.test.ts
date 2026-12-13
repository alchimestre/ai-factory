import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { test } from 'node:test';

const TOKEN = 'factory-test-token';
process.env.FACTORY_TOKEN = TOKEN;
// service.ts reads FACTORY_TOKEN when loaded, so everything that imports it is loaded after the variable is set.
const { createServer } = await import('../service.ts');
const { askPerson, humanTimeoutMs, questionsRoute } = await import('../questions.ts');

const server = createServer(async (request, response) => {
  if (!(await questionsRoute(request, response))) response.writeHead(404).end();
});
await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
test.after(() => {
  server.closeAllConnections();
  server.close();
});

function call(method: string, path: string, body?: unknown, caller: string | null = 'operator-0'): Promise<Response> {
  const headers: Record<string, string> = caller ? { 'x-factory-caller': caller, 'x-factory-token': TOKEN } : {};
  return fetch(`${url}${path}`, { method, headers, body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body) });
}

async function listed(): Promise<{ id: string; feature: string; commit: string; scenarios: string[]; asked: string }[]> {
  return ((await (await call('GET', '/questions')).json()) as { questions: never[] }).questions;
}

const ABOUT = { feature: 'greet', commit: 'agents/coder-0/greet at abc', scenarios: ['it shows'] };

test('an unsure verdict adds one open question with a 16-hex id', async () => {
  const waiting = askPerson(ABOUT, 60_000);
  const [question] = await listed();
  assert.match(question.id, /^[0-9a-f]{16}$/);
  assert.deepEqual({ feature: question.feature, commit: question.commit, scenarios: question.scenarios }, ABOUT);
  assert.ok(!Number.isNaN(Date.parse(question.asked)));
  await call('POST', `/questions/${question.id}`, { verdict: 'pass' });
  await waiting;
});

test('posting a verdict answers the waiting delivery and closes the question', async () => {
  const waiting = askPerson(ABOUT, 60_000);
  const [question] = await listed();
  const response = await call('POST', `/questions/${question.id}`, { verdict: 'fail', note: 'wrong colour' });
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { ok: true });
  assert.deepEqual(await waiting, { verdict: 'fail', note: 'wrong colour' });
  assert.deepEqual(await listed(), []);
  assert.equal((await call('POST', `/questions/${question.id}`, { verdict: 'pass' })).status, 404);
});

test('questions are listed oldest first', async () => {
  const first = askPerson({ ...ABOUT, feature: 'one' }, 60_000);
  await new Promise((resolve) => setTimeout(resolve, 5));
  const second = askPerson({ ...ABOUT, feature: 'two' }, 60_000);
  const questions = await listed();
  assert.deepEqual(questions.map((question) => question.feature), ['one', 'two']);
  for (const question of questions) await call('POST', `/questions/${question.id}`, { verdict: 'pass' });
  await Promise.all([first, second]);
});

test('malformed JSON, a bad verdict and a bad note get 400 and leave the question open', async () => {
  const waiting = askPerson(ABOUT, 60_000);
  const [question] = await listed();
  const bodies = ['{nope', { verdict: 'maybe' }, {}, { verdict: 'pass', note: 3 }, { verdict: 'pass', note: null }, { verdict: 'fail', note: 'x'.repeat(2001) }];
  for (const body of bodies) {
    const response = await call('POST', `/questions/${question.id}`, body);
    assert.equal(response.status, 400, JSON.stringify(body));
    assert.equal(typeof ((await response.json()) as { error: unknown }).error, 'string');
  }
  assert.equal((await listed()).length, 1);
  assert.equal((await call('POST', `/questions/${question.id}`, { verdict: 'pass', note: 'x'.repeat(2000) })).status, 200);
  await waiting;
});

test('an unknown id gets 404', async () => {
  const response = await call('POST', '/questions/0123456789abcdef', { verdict: 'pass' });
  assert.equal(response.status, 404);
  assert.equal(typeof ((await response.json()) as { error: unknown }).error, 'string');
});

test('a caller that is not the operator gets 403 on both routes and answers nothing', async () => {
  const waiting = askPerson(ABOUT, 60_000);
  const [question] = await listed();
  assert.equal((await call('GET', '/questions', undefined, 'coder-0')).status, 403);
  assert.equal((await call('POST', `/questions/${question.id}`, { verdict: 'pass' }, 'planner-0')).status, 403);
  assert.equal((await listed()).length, 1);
  await call('POST', `/questions/${question.id}`, { verdict: 'pass' });
  await waiting;
});

test('a question unanswered after the timeout closes with no answer', async () => {
  assert.equal(await askPerson(ABOUT, 20), undefined);
  assert.deepEqual(await listed(), []);
});

test('a timeout of 0 creates no question', async () => {
  assert.equal(await askPerson(ABOUT, 0), undefined);
  assert.deepEqual(await listed(), []);
});

test('with 50 questions open a new one is refused at once', async () => {
  const waiting = Array.from({ length: 50 }, () => askPerson(ABOUT, 60_000));
  assert.equal(await askPerson(ABOUT, 60_000), undefined);
  const questions = await listed();
  assert.equal(questions.length, 50);
  for (const question of questions) await call('POST', `/questions/${question.id}`, { verdict: 'pass' });
  await Promise.all(waiting);
});

test('a question first listed late expires one wait after the listing, not after creation', async () => {
  const waiting = askPerson(ABOUT, 300);
  await new Promise((resolve) => setTimeout(resolve, 150));
  assert.equal((await listed()).length, 1);
  await new Promise((resolve) => setTimeout(resolve, 250));
  assert.equal((await listed()).length, 1, 'still open past creation + wait');
  assert.equal(await waiting, undefined);
  assert.deepEqual(await listed(), []);
});

test('a later listing does not move the deadline', async () => {
  const waiting = askPerson(ABOUT, 300);
  await listed();
  await new Promise((resolve) => setTimeout(resolve, 200));
  await listed();
  await new Promise((resolve) => setTimeout(resolve, 200));
  assert.deepEqual(await listed(), []);
  assert.equal(await waiting, undefined);
});

test('a question never listed expires at creation + wait', async () => {
  assert.equal(await askPerson(ABOUT, 30), undefined);
  assert.deepEqual(await listed(), []);
});

test('HUMAN_TIMEOUT_SECONDS defaults to 0 and accepts 0', () => {
  for (const value of [undefined, '', 'abc', '-5']) assert.equal(humanTimeoutMs(value), 0);
  assert.equal(humanTimeoutMs('0'), 0);
  assert.equal(humanTimeoutMs('30'), 30_000);
});
