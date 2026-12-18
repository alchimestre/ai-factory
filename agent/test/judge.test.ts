import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { test } from 'node:test';
import { ClassifierError, MAX_LOGGED_BODY_LENGTH, captureCookies, decideOutcome, errorReply, fillRequest, fittedResponse, judgeScenarios, keysInExpectedOrder, outcomeOf, parseConfidenceFloor, parseScenario, requestBody, retryClassifier, send, summarise } from '../judge.ts';

const HTTP_FOUND = 302;

test('a failed behaviour fails the verdict even when another is unsure', () => {
  const verdict = summarise([
    { behaviour: 'greets by name', outcome: 'pass', observed: { status: 200, body: 'Hello' } },
    { behaviour: 'greets a stranger', outcome: 'unsure', observed: { status: 200, body: 'Hi' } },
    { behaviour: 'rejects a long name', outcome: 'fail', observed: { status: 500, body: 'boom' } },
  ]);
  assert.deepEqual(verdict, { verdict: 'fail', passed: 1, failed: [{ behaviour: 'rejects a long name', observed: { status: 500, body: 'boom' } }], unsure: ['greets a stranger'] });
});

test('a failed verdict entry holds the first 600 characters of the answer and nothing of the scenario', async () => {
  const server = createServer((_, response) => { response.statusCode = 500; response.end('y'.repeat(2000)); });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = `127.0.0.1:${(server.address() as AddressInfo).port}`;
  const scenario = { behaviour: 'secret behaviour', request: { method: 'POST', path: '/secret-path-xyz', body: 'secret-body-xyz' }, expect: 'secret-expect-xyz' };
  const stub: typeof decideOutcome = async () => ({ outcome: 'fail' });
  try {
    const verdict = await judgeScenarios('f', [scenario], address, {} as Parameters<typeof decideOutcome>[2], (() => {}) as never, stub);
    assert.equal(verdict.failed.length, 1);
    assert.equal(verdict.failed[0].observed.status, 500);
    assert.equal(verdict.failed[0].observed.body.length, 600);
    assert.deepEqual(Object.keys(verdict.failed[0]), ['behaviour', 'observed']);
    assert.doesNotMatch(JSON.stringify(verdict), /secret-(path|body|expect)-xyz|POST/);
  } finally {
    server.close();
  }
});

test('a request that gets no response is a failed entry with status null and an empty body', async () => {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = `127.0.0.1:${(server.address() as AddressInfo).port}`;
  server.close();
  const stub: typeof decideOutcome = async () => ({ outcome: 'fail' });
  const verdict = await judgeScenarios('f', [{ behaviour: 'b', request: { path: '/' }, expect: 'e' }], address, {} as Parameters<typeof decideOutcome>[2], (() => {}) as never, stub);
  assert.deepEqual(verdict.failed, [{ behaviour: 'b', observed: { status: null, body: '' } }]);
});

test('requests go out in order while earlier answers are still being classified, and results keep scenario order', async () => {
  const paths: string[] = [];
  const server = createServer((request, response) => { paths.push(request.url ?? ''); response.end('ok'); });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = `127.0.0.1:${(server.address() as AddressInfo).port}`;
  const { promise: firstHeld, resolve: releaseFirst } = Promise.withResolvers<void>();
  const stub: typeof decideOutcome = async (scenario) => {
    if (scenario.behaviour === 'first') await firstHeld;
    else releaseFirst();
    return { outcome: scenario.behaviour === 'first' ? 'fail' : 'pass' };
  };
  const scenarios = ['first', 'second'].map((behaviour) => ({ behaviour, request: { path: `/${behaviour}` }, expect: 'e' }));
  try {
    const verdict = await judgeScenarios('f', scenarios, address, {} as Parameters<typeof decideOutcome>[2], (() => {}) as never, stub);
    assert.deepEqual(paths, ['/first', '/second']);
    assert.deepEqual(verdict.failed.map(({ behaviour }) => behaviour), ['first']);
    assert.equal(verdict.passed, 1);
  } finally {
    server.close();
  }
});

test('a classification that fails while a later request is in flight rejects the verdict instead of crashing', async () => {
  const { promise: firstFailed, resolve: failFirst } = Promise.withResolvers<void>();
  const server = createServer((request, response) => {
    if (request.url === '/second') void firstFailed.then(() => response.end('ok'));
    else response.end('ok');
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = `127.0.0.1:${(server.address() as AddressInfo).port}`;
  const stub: typeof decideOutcome = async (scenario) => {
    if (scenario.behaviour !== 'first') return { outcome: 'pass' };
    failFirst();
    throw new ClassifierError('classifier: overloaded');
  };
  const scenarios = ['first', 'second'].map((behaviour) => ({ behaviour, request: { path: `/${behaviour}` }, expect: 'e' }));
  try {
    await assert.rejects(judgeScenarios('f', scenarios, address, {} as Parameters<typeof decideOutcome>[2], (() => {}) as never, stub), /overloaded/);
  } finally {
    server.close();
  }
});

test('only a confident answer passes or fails a scenario', () => {
  assert.equal(outcomeOf(0.98), 'pass');
  assert.equal(outcomeOf(0.5), 'unsure');
  assert.equal(outcomeOf(0.02), 'fail');
});

test('the confidence floor defaults to 0.7 when absent or empty', () => {
  assert.equal(parseConfidenceFloor(undefined), 0.7);
  assert.equal(parseConfidenceFloor(''), 0.7);
});

test('a floor strictly between 0.5 and 1 is accepted', () => {
  assert.equal(parseConfidenceFloor('0.85'), 0.85);
});

test('any other floor throws an error naming CONFIDENCE_FLOOR and the value', () => {
  for (const raw of ['0.5', '1', '0', '1.5', '-1', 'abc', 'NaN']) assert.throws(() => parseConfidenceFloor(raw), new RegExp(`CONFIDENCE_FLOOR.*"${raw}"`));
});

test('a floor of 0.85 counts 0.8 as unsure and 0.9 as pass', () => {
  assert.equal(outcomeOf(0.8, 0.85), 'unsure');
  assert.equal(outcomeOf(0.9, 0.85), 'pass');
});

test('a scenario needs a behaviour, an expectation and an absolute path', () => {
  const scenario = { behaviour: 'greets by name', request: { path: '/greet?name=Ada' }, expect: 'Hello, Ada!' };
  assert.deepEqual(parseScenario('a.json', JSON.stringify(scenario)), scenario);
  assert.throws(() => parseScenario('b.json', JSON.stringify({ ...scenario, request: { path: 'greet' } })), /b\.json/);
});

test('a long response body is cut so the classifier text stays under its limit', () => {
  const scenario = { behaviour: 'lists events', request: { path: '/api/events' }, expect: 'Status 200 and the events' };
  const body = '"é\n'.repeat(3_000);
  const fitted = fittedResponse(scenario, { status: 200, contentType: 'application/json', body });
  assert.ok(Buffer.byteLength(JSON.stringify({ request: scenario.request, response: fitted, expected: scenario.expect })) <= 8_192 - 512);
  assert.ok(body.startsWith(fitted.body) && fitted.body.length > 0);
  const short = { status: 200, contentType: 'text/plain', body: 'ok' };
  assert.equal(fittedResponse(scenario, short), short);
});

test('a large binary request body does not push the response out of the classifier text', () => {
  const photoBytes = 15_000;
  const scenario = { behaviour: 'uploads a photo', request: { method: 'POST', path: '/api/photos', bodyHex: 'ff'.repeat(photoBytes) }, expect: 'Status 201' };
  const response = { status: 201, contentType: 'application/json', body: '{"id":"a1","status":"done"}' };
  assert.equal(fittedResponse(scenario, response), response);
});

test('a redirect is observed, not followed', async () => {
  const server = createServer((_, response) => {
    response.writeHead(HTTP_FOUND, { location: '/welcome' }).end();
  });
  const listening = Promise.withResolvers<void>();
  server.listen(0, '127.0.0.1', listening.resolve);
  await listening.promise;
  const { port } = server.address() as AddressInfo;
  const observed = await send(`127.0.0.1:${port}`, { path: '/' });
  server.close();
  assert.ok('status' in observed);
  assert.equal(observed.status, HTTP_FOUND);
  assert.equal(observed.location, '/welcome');
});

test('a later request carries the cookie an earlier response set', () => {
  const cookies = new Map<string, string>();
  captureCookies(['app_session=abc123; Path=/; HttpOnly'], cookies);
  const filled = fillRequest({ path: '/admin/funnel?token={{cookie:app_session}}', headers: { Cookie: 'app_session={{cookie:app_session}}' } }, cookies);
  assert.deepEqual(filled, { path: '/admin/funnel?token=abc123', headers: { Cookie: 'app_session=abc123' } });
});

function flaky(failures: number) {
  const state = { calls: 0, waits: [] as number[] };
  const call = async () => {
    if (++state.calls <= failures) throw new Error('classifier: overloaded');
    return 'pass';
  };
  const wait = async (ms: number) => {
    state.waits.push(ms);
  };
  return { state, call, wait };
}

test('a classifier that fails once, then succeeds, answers after 2 calls', async () => {
  const { state, call, wait } = flaky(1);
  assert.equal(await retryClassifier(call, wait), 'pass');
  assert.equal(state.calls, 2);
  assert.deepEqual(state.waits, [1000]);
});

test('a classifier that fails twice, then succeeds, answers after 3 calls', async () => {
  const { state, call, wait } = flaky(2);
  assert.equal(await retryClassifier(call, wait), 'pass');
  assert.equal(state.calls, 3);
  assert.deepEqual(state.waits, [1000, 2000]);
});

test('a classifier that fails three times throws its error after exactly 3 calls', async () => {
  const { state, call, wait } = flaky(3);
  await assert.rejects(retryClassifier(call, wait), /classifier: overloaded/);
  assert.equal(state.calls, 3);
  assert.deepEqual(state.waits, [1000, 2000]);
});

const SCENARIO = { behaviour: 'greets', request: { path: '/' }, expect: 'Hello' };
// A chat model whose API has no provider: every classifier call fails, whatever the library's message.
const BROKEN_CLASSIFIER = { chat: { api: 'no-such-api', provider: 'none', id: 'none' } } as unknown as Parameters<typeof decideOutcome>[2];

test('a classifier that keeps failing makes decideOutcome throw after waits of 1000 then 2000 ms and none after the third failure', async () => {
  const waits: number[] = [];
  const observed = { status: 200, contentType: 'text/plain', location: '', setCookie: [], body: 'Hello' };
  await assert.rejects(decideOutcome(SCENARIO, observed, BROKEN_CLASSIFIER, async (ms) => { waits.push(ms); }));
  assert.deepEqual(waits, [1000, 2000]);
});

test('an error reply for a classifier error carries kind classifier', () => {
  assert.deepEqual(errorReply(new ClassifierError('classifier: overloaded')), { error: 'Error: classifier: overloaded', kind: 'classifier' });
});

test('an error reply for any other error has no kind, even when its text says classifier', () => {
  const reply = errorReply(new Error('classifier: overloaded'));
  assert.equal('kind' in reply, false);
  assert.equal(reply.error, 'Error: classifier: overloaded');
});

test('a failed request is a fail without any classifier call or wait', async () => {
  const waits: number[] = [];
  const untouchable = new Proxy({}, { has: () => { throw new Error('classifier touched'); } }) as Parameters<typeof decideOutcome>[2];
  assert.equal((await decideOutcome(SCENARIO, { error: 'ECONNREFUSED' }, untouchable, async (ms) => { waits.push(ms); })).outcome, 'fail');
  assert.deepEqual(waits, []);
});

test('a scenario that fails logs the status and the first MAX_LOGGED_BODY_LENGTH characters of the body', async () => {
  const long = 'x'.repeat(MAX_LOGGED_BODY_LENGTH + 100);
  const server = createServer((_, response) => { response.statusCode = 503; response.end(long); });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = `127.0.0.1:${(server.address() as AddressInfo).port}`;
  const entries: [string, object][] = [];
  const stub: typeof decideOutcome = async () => ({ outcome: 'fail', probability: 0.42 });
  try {
    const verdict = await judgeScenarios('f', [SCENARIO], address, {} as Parameters<typeof decideOutcome>[2],
      ((message: string, fields: object) => { entries.push([message, fields]); }) as never,
      stub);
    assert.equal(verdict.verdict, 'fail');
  } finally {
    server.close();
  }
  assert.equal(entries.length, 1);
  assert.equal(entries[0][0], 'scenario not passed');
  const fields = entries[0][1] as { status: number; body: string; probability?: number };
  assert.equal(fields.status, 503);
  assert.equal(fields.body, long.slice(0, MAX_LOGGED_BODY_LENGTH));
  assert.equal(fields.probability, 0.42);
  assert.equal('reason' in fields, false);
});

test('a binary request body is sent as bytes, padded to its length', () => {
  assert.deepEqual(requestBody({ path: '/api/rooms', bodyHex: 'ffd8ff', bodyLength: 5 }), new Uint8Array([0xff, 0xd8, 0xff, 0, 0]));
});

test('a JSON body is judged with its keys in the order the expectation names them', () => {
  const expect = 'Status 200 with body {"roomId": "<uuid>", "status": "analyzed", "arrangement": {"source": "llm", "items": [{"n": 1, "itemId": "f1", "category": "<text>", "x": <number>, "y": <number>, "rationale": "<text>"}]}}';
  const body = '{"arrangement":{"items":[{"category":"canapé","itemId":"f1","n":1,"rationale":"r","x":0.2,"y":0.8}],"source":"llm"},"extra":true,"roomId":"u","status":"analyzed"}';
  const reordered = keysInExpectedOrder(expect, { status: 200, body });
  assert.equal(reordered.body, '{"roomId":"u","status":"analyzed","arrangement":{"source":"llm","items":[{"n":1,"itemId":"f1","category":"canapé","x":0.2,"y":0.8,"rationale":"r"}]},"extra":true}');
  assert.equal(keysInExpectedOrder(expect, { status: 200, body: 'not json' }).body, 'not json');
});
