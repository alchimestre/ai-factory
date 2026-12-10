import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { test } from 'node:test';

const TOKEN = 'factory-test-token';
process.env.FACTORY_TOKEN = TOKEN;
// service.ts reads FACTORY_TOKEN when loaded, so it is imported after the variable is set.
const { useFactoryIdentity } = await import('./service.ts');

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
