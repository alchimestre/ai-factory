import assert from 'node:assert/strict';
import { request as httpRequest } from 'node:http';
import type { AddressInfo } from 'node:net';
import { test } from 'node:test';

process.env.FACTORY_TOKEN = 'factory-test-token';
// service.ts reads FACTORY_TOKEN when loaded, so both modules are imported after the variable is set.
const { createServer, MAX_BODY_BYTES } = await import('../service.ts');
const { handle } = await import('../judge.ts');

async function statusOfPost(path: string, bytes: number): Promise<number> {
  const server = createServer((request, response) => handle(request, response, 'orchestrator-0', 'http://scenarios', {} as never));
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  const outgoing = httpRequest({ port, host: '127.0.0.1', method: 'POST', path });
  outgoing.on('error', () => undefined);
  const status = new Promise<number>((resolve) => outgoing.on('response', (response) => {
    response.resume();
    response.on('close', () => resolve(response.statusCode ?? 0));
  }));
  // Chunked, so only the bytes received can tell the route the body is too large.
  outgoing.write(Buffer.alloc(bytes, 'a'));
  outgoing.end();
  const answered = await status;
  server.closeAllConnections();
  server.close();
  return answered;
}

test('a verdict request with a body over the limit is answered 413', async () => {
  assert.equal(await statusOfPost('/verdicts', MAX_BODY_BYTES + 1), 413);
});

test('a journeys request with a body over the limit is answered 413', async () => {
  assert.equal(await statusOfPost('/journeys', MAX_BODY_BYTES + 1), 413);
});

test('a verdict request whose body is not JSON is answered 400', async () => {
  assert.equal(await statusOfPost('/verdicts', 3), 400);
});
