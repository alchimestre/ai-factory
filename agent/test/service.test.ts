import assert from 'node:assert/strict';
import { createServer, request as httpRequest } from 'node:http';
import { connect, type AddressInfo } from 'node:net';
import { mock, test } from 'node:test';

const TOKEN = 'factory-test-token';
process.env.FACTORY_TOKEN = TOKEN;
// service.ts reads FACTORY_TOKEN when loaded, so it is imported after the variable is set.
const { agentOf, BadRequest, createServer: createAgentServer, LOCAL_PORTS_ENV, MAX_BODY_BYTES, patientDispatcher, readBody, reply, requireCaller, useFactoryIdentity } = await import('../service.ts');

type Listener = Parameters<typeof createAgentServer>[0];

async function serving(handler: Listener): Promise<{ port: number; close: () => void }> {
  const server = createAgentServer(handler);
  const { promise, resolve } = Promise.withResolvers<void>();
  server.listen(0, '127.0.0.1', resolve);
  await promise;
  return { port: (server.address() as AddressInfo).port, close: () => { server.closeAllConnections(); server.close(); } };
}

async function post(port: number, body: string): Promise<{ status: number; body: { error?: string } }> {
  const response = await fetch(`http://127.0.0.1:${port}/`, { method: 'POST', body });
  return { status: response.status, body: (await response.json()) as { error?: string } };
}

test('the factory token goes to localhost agents only, never to other hosts', async () => {
  const tokenByHost = new Map<string, unknown>();
  const server = createServer((request, response) => {
    tokenByHost.set(new URL(`http://${request.headers.host}`).hostname, request.headers['x-factory-token']);
    response.end();
  });
  const { promise: listening, resolve } = Promise.withResolvers<void>();
  server.listen(0, '::', resolve);
  await listening;
  const { port } = server.address() as AddressInfo;
  useFactoryIdentity('coder-0');
  await fetch(`http://localhost:${port}/`);
  await fetch(`http://127.0.0.1:${port}/`);
  server.close();
  assert.equal(tokenByHost.get('localhost'), TOKEN);
  assert.equal(tokenByHost.get('127.0.0.1'), undefined);
});

test('a patient call outlasts the factory response timeout that cuts an ordinary call short', async () => {
  const FACTORY_HEADERS_TIMEOUT_MS = 50;
  // undici checks its timeouts on a coarse tick, about a second, so the reply has to be later than that.
  const SLOW_HEADERS_MS = 2500;
  const PATIENT_TIMEOUT_MS = 10_000;
  // undici's headers timer runs on the real clock, so the slow reply needs a real delay.
  const server = createServer((_request, response) => void setTimeout(() => response.end('late'), SLOW_HEADERS_MS));
  const { promise: listening, resolve } = Promise.withResolvers<void>();
  server.listen(0, '127.0.0.1', resolve);
  await listening;
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
  useFactoryIdentity('planner-0', { headersTimeout: FACTORY_HEADERS_TIMEOUT_MS });
  try {
    await assert.rejects(fetch(url), (error: Error) => (error.cause as { code?: string }).code === 'UND_ERR_HEADERS_TIMEOUT');
    const response = await fetch(url, { dispatcher: patientDispatcher(PATIENT_TIMEOUT_MS) } as RequestInit);
    assert.equal(await response.text(), 'late');
  } finally {
    useFactoryIdentity('coder-0');
    server.closeAllConnections();
    server.close();
  }
});

test('a handler that throws gets 500 with its message', async () => {
  const service = await serving(async () => { throw new Error('disk on fire'); });
  const { status, body } = await post(service.port, '{}');
  service.close();
  assert.equal(status, 500);
  assert.deepEqual(body, { error: 'disk on fire' });
});

test('a handler that throws BadRequest gets 400 with its message', async () => {
  const service = await serving(async () => { throw new BadRequest('needs a name'); });
  const { status, body } = await post(service.port, '{}');
  service.close();
  assert.equal(status, 400);
  assert.deepEqual(body, { error: 'needs a name' });
});

test('a body that is not valid JSON gets 400', async () => {
  const service = await serving(async (request, response) => {
    reply(response, 200, JSON.parse(await readBody(request)) as object);
  });
  const { status } = await post(service.port, '{not json');
  service.close();
  assert.equal(status, 400);
});

test('a handler that replies and then throws sends one response and logs the error', async () => {
  const logged = mock.method(console, 'error', () => undefined);
  const service = await serving(async (_request, response) => {
    reply(response, 200, { ok: true });
    throw new Error('late failure');
  });
  const { status, body } = await post(service.port, '{}');
  await new Promise((resolve) => setImmediate(resolve));
  service.close();
  const errors = logged.mock.calls.map((call) => String(call.arguments[0]));
  logged.mock.restore();
  assert.equal(status, 200);
  assert.deepEqual(body, { ok: true });
  assert.equal(errors.length, 1);
  assert.match(errors[0], /late failure/);
});

test('a Content-Length over the limit gets 413 before the handler runs, though no body is sent', async () => {
  let read = false;
  const service = await serving(async (_request, response) => {
    read = true;
    reply(response, 200, {});
  });
  const socket = connect(service.port, '127.0.0.1');
  socket.write(`POST / HTTP/1.1\r\nHost: x\r\nContent-Length: ${MAX_BODY_BYTES + 1}\r\n\r\n`);
  let answer = '';
  socket.on('data', (chunk) => { answer += chunk; });
  await new Promise((resolve) => socket.once('close', resolve));
  service.close();
  assert.match(answer, /^HTTP\/1\.1 413 /);
  assert.match(answer, /"request body too large"/);
  assert.equal(read, false);
});

test('a streamed body one byte over the limit gets exactly one 413', async () => {
  let handled = 0;
  const service = await serving(async (request, response) => {
    handled++;
    reply(response, 200, { length: (await readBody(request)).length });
  });
  const megabyte = Buffer.alloc(1024 * 1024);
  const outgoing = httpRequest({ port: service.port, host: '127.0.0.1', method: 'POST' });
  outgoing.on('error', () => undefined);
  const responses: number[] = [];
  const answered = new Promise<void>((resolve) => outgoing.on('response', (response) => {
    responses.push(response.statusCode ?? 0);
    response.resume();
    response.on('close', resolve);
  }));
  for (let sent = 0; sent < 10; sent++) outgoing.write(megabyte);
  outgoing.write(Buffer.alloc(1));
  outgoing.end();
  await answered;
  service.close();
  assert.deepEqual(responses, [413]);
  assert.equal(handled, 1);
});

test('a body of exactly the limit is accepted', async () => {
  const service = await serving(async (request, response) => {
    reply(response, 200, { length: Buffer.byteLength(await readBody(request)) });
  });
  const { status, body } = await post(service.port, 'a'.repeat(MAX_BODY_BYTES));
  service.close();
  assert.equal(status, 200);
  assert.deepEqual(body, { length: MAX_BODY_BYTES });
});

// requireCaller on a request carrying `caller` (or none) and the token; `written` is what the response got.
function requiring(caller: string | undefined, pattern: RegExp) {
  const headers = caller === undefined ? {} : { 'x-factory-caller': caller, 'x-factory-token': TOKEN };
  const written: { status?: number; body?: string } = {};
  const response = { writeHead: (status: number) => { written.status = status; return response; }, end: (body: string) => { written.body = body; } };
  const returned = requireCaller({ headers } as never, response as never, pattern);
  return { returned, written };
}

test('requireCaller answers 401 and returns nothing when there is no caller', () => {
  const { returned, written } = requiring(undefined, /^planner-\d+$/);
  assert.equal(returned, undefined);
  assert.equal(written.status, 401);
});

test('requireCaller answers 403 caller <name> refused when the name does not match', () => {
  const { returned, written } = requiring('coder-1', /^planner-\d+$/);
  assert.equal(returned, undefined);
  assert.equal(written.status, 403);
  assert.deepEqual(JSON.parse(written.body ?? ''), { error: 'caller coder-1 refused' });
});

test('requireCaller returns the name of a matching caller and writes no response', () => {
  const { returned, written } = requiring('planner-0', /^planner-\d+$/);
  assert.equal(returned, 'planner-0');
  assert.deepEqual(written, {});
});

test('agentOf names a cluster URL by its pod, whatever follows the first dot', () => {
  assert.equal(agentOf('https://coder-0.coder.agents.svc:8443'), 'coder-0');
  assert.equal(agentOf('https://judge-0.judge.ns.svc'), 'judge-0');
  assert.equal(agentOf('https://forgejo/path'), 'forgejo');
  assert.equal(agentOf('http://sandbox-abc.sandboxes.svc:8080'), 'sandbox-abc');
});

test('agentOf names a local URL by the agent assigned to its port, on localhost and 127.0.0.1', () => {
  const assigned = { 'orchestrator-0': 40001, 'coder-1': 40002, 'launcher-0': 40003 };
  process.env[LOCAL_PORTS_ENV] = JSON.stringify(assigned);
  for (const [pod, port] of Object.entries(assigned)) {
    assert.equal(agentOf(`http://localhost:${port}`), pod);
    assert.equal(agentOf(`http://127.0.0.1:${port}/a2a`), pod);
  }
  delete process.env[LOCAL_PORTS_ENV];
});

test('agentOf never names an unknown local port localhost or 127', () => {
  process.env[LOCAL_PORTS_ENV] = JSON.stringify({ 'coder-0': 40002 });
  for (const url of ['http://localhost:1', 'http://127.0.0.1:54321', 'http://localhost']) {
    assert.doesNotMatch(agentOf(url), /^(localhost|127)/);
  }
  delete process.env[LOCAL_PORTS_ENV];
  assert.equal(agentOf('http://localhost:1'), 'local-1');
});
