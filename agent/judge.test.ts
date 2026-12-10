import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { test } from 'node:test';
import { captureCookies, fillRequest, fittedResponse, keysInExpectedOrder, outcomeOf, parseScenario, requestBody, send, summarise } from './judge.ts';

const HTTP_FOUND = 302;

test('a failed behaviour fails the verdict even when another is unsure', () => {
  const verdict = summarise([
    { behaviour: 'greets by name', outcome: 'pass' },
    { behaviour: 'greets a stranger', outcome: 'unsure' },
    { behaviour: 'rejects a long name', outcome: 'fail' },
  ]);
  assert.deepEqual(verdict, { verdict: 'fail', passed: 1, failed: ['rejects a long name'], unsure: ['greets a stranger'] });
});

test('only a confident answer passes or fails a scenario', () => {
  assert.equal(outcomeOf(0.98), 'pass');
  assert.equal(outcomeOf(0.5), 'unsure');
  assert.equal(outcomeOf(0.02), 'fail');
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
