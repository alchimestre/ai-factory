import { test, mock } from 'node:test';
import https from 'node:https';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import type { AddressInfo } from 'node:net';
import type { IncomingMessage } from 'node:http';

// The local binding makes the shared server plain HTTP, with the caller named in headers.
Object.assign(process.env, {
  FACTORY_TOKEN: 'secret',
  ORCHESTRATOR: 'orchestrator',
  OBSERVERS: 'obs',
  AGENTS_NAMESPACE: 'agents',
  SANDBOX_NAMESPACE: 'sandboxes',
  GIT_URL: 'https://git.invalid',
  CODE_REPO: 'o/r',
  POD_IP: '127.0.0.1',
  FETCH_IMAGE: 'fetch',
  BUILD_IMAGE: 'build',
  BUILD_COMMAND: 'true',
  RUN_COMMAND: 'true',
  NPM_REGISTRY: 'http://registry.invalid',
});
const { createServer } = await import('../../agent/service.ts');
const { handleControl, handleArchive, collectJson, archiveTokens } = (await import('../launcher.ts')).testing;

const identity = { 'x-factory-caller': 'orchestrator', 'x-factory-token': 'secret' };

async function serve(handler: Parameters<typeof createServer>[0]) {
  const server = createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return { url, close: () => server.close() };
}

test('a malformed JSON body on POST /sandboxes answers 400 and the next request is still served', async () => {
  const server = await serve(handleControl);
  try {
    const bad = await fetch(`${server.url}/sandboxes`, { method: 'POST', headers: identity, body: '{not json' });
    assert.equal(bad.status, 400);
    const later = await fetch(`${server.url}/other`, { headers: identity });
    assert.equal(later.status, 404);
  } finally {
    server.close();
  }
});

test('collectJson rejects instead of throwing when the Kubernetes reply is not JSON', async () => {
  const response = Object.assign(new EventEmitter(), { statusCode: 200 }) as unknown as IncomingMessage;
  const outcome = new Promise((resolve, reject) => collectJson(response, resolve, reject));
  response.emit('data', Buffer.from('<html>bad gateway</html>'));
  assert.doesNotThrow(() => response.emit('end'));
  await assert.rejects(outcome, SyntaxError);
});

test('an archive token works once and a second fetch with it is refused', async () => {
  const server = await serve(handleArchive);
  try {
    archiveTokens.set('abc', { id: 'sandbox', sha: 'a'.repeat(40) });
    const first = await fetch(`${server.url}/archive/abc`);
    assert.notEqual(first.status, 404);
    assert.equal(archiveTokens.has('abc'), false);
    const second = await fetch(`${server.url}/archive/abc`);
    assert.equal(second.status, 404);
    assert.deepEqual(await second.json(), { error: 'unknown or used token' });
  } finally {
    server.close();
  }
});

test('the archive is fetched from the git host at the repo, commit and tar.gz path', async () => {
  const urls: string[] = [];
  const get = mock.method(https, 'get', (url: string, _options: unknown, answer: (git: { statusCode: number }) => void) => {
    urls.push(url);
    queueMicrotask(() => answer({ statusCode: 502 }));
    return new EventEmitter();
  });
  // The TLS files exist only in a pod; stand in for them and refresh the named ESM bindings.
  const read = mock.method(fs, 'readFileSync', () => Buffer.from('pem'));
  syncBuiltinESMExports();
  const server = await serve(handleArchive);
  try {
    const sha = 'b'.repeat(40);
    archiveTokens.set('xyz', { id: 'sandbox', sha });
    await fetch(`${server.url}/archive/xyz`);
    const base = process.env.GIT_URL;
    const repo = process.env.CODE_REPO;
    assert.deepEqual(urls, [`${base}/api/v1/repos/${repo}/archive/${sha}.tar.gz`]);
  } finally {
    get.mock.restore();
    read.mock.restore();
    syncBuiltinESMExports();
    server.close();
  }
});
