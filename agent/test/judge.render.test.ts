import assert from 'node:assert/strict';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { test } from 'node:test';
import { decideOutcome, judgeScenarios } from '../judge.ts';

type Handler = (request: IncomingMessage, response: ServerResponse) => void;
const listen = async (handler: Handler) => {
  const server = createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { server, address: `127.0.0.1:${(server.address() as AddressInfo).port}` };
};

const html = (body: string): Handler => (_, response) => { response.setHeader('content-type', 'text/html; charset=utf-8'); response.end(body); };
const classifier = {} as Parameters<typeof judgeScenarios>[3];

// Runs one scenario and returns the body the judge decided on, the log lines and the requests the renderer saw.
async function run(app: Handler, renderer: Handler | undefined, request: object = { path: '/list?x=1&y=2', headers: { Cookie: 'sid=abc' } }, unreachable = false) {
  const appServer = await listen(app);
  const rendererServer = await listen(renderer ?? ((_, response) => response.end()));
  const seen: { url: string; cookie?: string }[] = [];
  const wrapped: Handler = (incoming, response) => { seen.push({ url: incoming.url ?? '', cookie: incoming.headers.cookie }); renderer?.(incoming, response); };
  rendererServer.server.removeAllListeners('request');
  rendererServer.server.on('request', wrapped);
  const renderAddress = unreachable ? '127.0.0.1:1' : rendererServer.address;
  const logs: [string, object][] = [];
  const decided: { status: number; body: string }[] = [];
  const stub: typeof decideOutcome = async (_, observed) => { decided.push(observed as { status: number; body: string }); return { outcome: 'pass' }; };
  try {
    await judgeScenarios('f', [{ behaviour: 'lists', request, expect: 'x' } as never], appServer.address, classifier,
      ((message: string, fields: object) => { logs.push([message, fields]); }) as never, stub, renderAddress);
  } finally {
    appServer.server.close();
    rendererServer.server.close();
  }
  return { decided, logs, seen };
}

const renderer: Handler = (_, response) => { response.setHeader('content-type', 'text/html'); response.end('<ul><li>filled</li></ul>'); };

test('an HTML page is judged on the rendered body, rendered with the scenario path, query and cookie', async () => {
  const { decided, seen } = await run(html('<ul></ul>'), renderer);
  assert.equal(decided[0].body, '<ul><li>filled</li></ul>');
  assert.equal(decided[0].status, 200);
  assert.deepEqual(seen, [{ url: `/render?path=${encodeURIComponent('/list?x=1&y=2')}`, cookie: 'sid=abc' }]);
});

test('a renderer answering 502 is logged and the raw body is judged', async () => {
  const { decided, logs } = await run(html('<ul></ul>'), (_, response) => { response.statusCode = 502; response.end('boom'); });
  assert.equal(decided[0].body, '<ul></ul>');
  assert.equal(logs.length, 1);
  assert.equal(logs[0][0], 'render failed');
  assert.match(JSON.stringify(logs[0][1]), /lists.*502/);
});

test('an unreachable renderer is logged and the raw body is judged', async () => {
  const { decided, logs } = await run(html('<ul></ul>'), undefined, undefined, true);
  assert.equal(decided[0].body, '<ul></ul>');
  assert.equal(logs[0][0], 'render failed');
});

test('the renderer is not called for a JSON response', async () => {
  const { decided, seen } = await run((_, response) => { response.setHeader('content-type', 'application/json'); response.end('[]'); }, renderer);
  assert.equal(decided[0].body, '[]');
  assert.deepEqual(seen, []);
});

test('the renderer is not called for a POST', async () => {
  const { seen } = await run(html('<ul></ul>'), renderer, { method: 'POST', path: '/list' });
  assert.deepEqual(seen, []);
});

test('the renderer is not called for a non-200 HTML response', async () => {
  const { decided, seen } = await run((_, response) => { response.statusCode = 404; response.setHeader('content-type', 'text/html'); response.end('missing'); }, renderer);
  assert.equal(decided[0].body, 'missing');
  assert.deepEqual(seen, []);
});

test('without a render address the page is judged raw', async () => {
  const appServer = await listen(html('<ul></ul>'));
  const decided: string[] = [];
  const stub: typeof decideOutcome = async (_, observed) => { decided.push((observed as { body: string }).body); return { outcome: 'pass' }; };
  try {
    await judgeScenarios('f', [{ behaviour: 'lists', request: { path: '/' }, expect: 'x' }], appServer.address, classifier, (() => undefined) as never, stub);
  } finally {
    appServer.server.close();
  }
  assert.deepEqual(decided, ['<ul></ul>']);
});
