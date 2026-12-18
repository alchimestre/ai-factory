import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, afterEach, before, test } from 'node:test';
import { createOrKeep, KubeResponseTooLarge, KubeStatusError, kubeRequest, kubeText, useKubeConnection } from '../kube.ts';

const BIG_BYTES = 5_000;
const CAP_BYTES = 1_000;
const STATUS_CONFLICT = 409;
const STATUS_NOT_FOUND = 404;
const STATUS_SERVER_ERROR = 500;

const seen: http.IncomingHttpHeaders[] = [];
let reply = (_url: string): { status: number; body: string } => ({ status: 200, body: '{}' });
const bodies: string[] = [];
const server = http.createServer((request, response) => {
  seen.push(request.headers);
  let received = '';
  request.on('data', (chunk: Buffer) => { received += chunk; });
  request.on('end', () => {
    bodies.push(received);
    const { status, body } = reply(request.url ?? '/');
    response.writeHead(status).end(body);
  });
});

before(async () => {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  useKubeConnection((method, path, headers, onResponse) => http.request({ host: '127.0.0.1', port, method, path, headers }, onResponse));
});

afterEach(() => {
  seen.length = 0;
  bodies.length = 0;
});

after(() => {
  useKubeConnection();
  server.close();
});

test('a response larger than maxBytes is refused when the cap is passed', async () => {
  reply = () => ({ status: 200, body: 'x'.repeat(BIG_BYTES) });
  await assert.rejects(kubeText('/log', { maxBytes: CAP_BYTES }), KubeResponseTooLarge);
});

test('the same response is returned in full when no cap is passed', async () => {
  reply = () => ({ status: 200, body: 'x'.repeat(BIG_BYTES) });
  assert.equal((await kubeText('/log')).length, BIG_BYTES);
});

test('a response within maxBytes is returned in full', async () => {
  reply = () => ({ status: 200, body: 'small' });
  assert.equal(await kubeText('/log', { maxBytes: CAP_BYTES }), 'small');
});

test('a bodyless request sends no Content-Type header', async () => {
  reply = () => ({ status: 200, body: '{}' });
  await kubeRequest('GET', '/api');
  await kubeRequest('DELETE', '/api/x');
  assert.equal(seen.length, 2);
  assert.ok(seen.every((headers) => headers['content-type'] === undefined));
});

test('a request with a body sends application/json and the body', async () => {
  reply = () => ({ status: 201, body: '{"ok":true}' });
  assert.deepEqual(await kubeRequest('POST', '/api', { kind: 'Pod' }), { ok: true });
  assert.equal(seen[0]['content-type'], 'application/json');
  assert.deepEqual(bodies, ['{"kind":"Pod"}']);
});

test('an empty answer reads as an empty object', async () => {
  reply = () => ({ status: 200, body: '' });
  assert.deepEqual(await kubeRequest('GET', '/api'), {});
});

test('a failed call carries the status and the message the API gave', async () => {
  reply = () => ({ status: STATUS_NOT_FOUND, body: '{"message":"pods \\"x\\" not found"}' });
  await assert.rejects(kubeRequest('GET', '/api/x'), (error: KubeStatusError) => {
    assert.equal(error.status, STATUS_NOT_FOUND);
    assert.equal(error.message, 'pods "x" not found');
    return true;
  });
});

test('a failed call without a message says kubernetes answered the status, and keeps the body', async () => {
  reply = () => ({ status: STATUS_SERVER_ERROR, body: 'upstream broke' });
  await assert.rejects(kubeText('/log'), (error: KubeStatusError) => {
    assert.equal(error.message, `kubernetes answered ${STATUS_SERVER_ERROR}`);
    assert.equal(error.status, STATUS_SERVER_ERROR);
    assert.equal(error.text, 'upstream broke');
    return true;
  });
});

test('createOrKeep treats 409 as success and rethrows any other failure', async () => {
  reply = () => ({ status: STATUS_CONFLICT, body: '{"message":"exists"}' });
  await createOrKeep('/api/pods', { kind: 'Pod' });
  reply = () => ({ status: STATUS_SERVER_ERROR, body: '{"message":"boom"}' });
  await assert.rejects(createOrKeep('/api/pods', { kind: 'Pod' }), { message: 'boom' });
});
