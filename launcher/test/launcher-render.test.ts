import { test, mock } from 'node:test';
import https from 'node:https';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import type { AddressInfo } from 'node:net';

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
const { handleControl } = (await import('../launcher.ts')).testing;
const { RENDER_PORT } = await import('../sandbox.ts');

const identity = { 'x-factory-caller': 'orchestrator', 'x-factory-token': 'secret' };
const SHA = 'c'.repeat(40);

type Claim = { metadata: { name: string; annotations: Record<string, string> } };

// Runs the launcher's control API against a Kubernetes that keeps the one claim it is given.
async function withLauncher(run: (url: string, claim: () => Claim | undefined) => Promise<void>): Promise<void> {
  let claim: Claim | undefined;
  const request = mock.method(https, 'request', (options: { method: string; path: string }, callback: (response: EventEmitter) => void) => {
    const fake = new EventEmitter() as EventEmitter & { end: (body?: string) => void };
    fake.end = (body?: string) => {
      let status = 200;
      let payload: object = { items: [] };
      if (options.path.includes('/statefulsets/')) payload = { spec: { replicas: 1 } };
      else if (options.method === 'POST' && options.path.endsWith('/persistentvolumeclaims')) {
        claim = JSON.parse(body ?? '{}') as Claim;
        status = 201;
        payload = claim;
      } else if (options.path.includes('/persistentvolumeclaims/')) payload = claim as object;
      const response = Object.assign(new EventEmitter(), { statusCode: status });
      queueMicrotask(() => {
        callback(response);
        response.emit('data', Buffer.from(JSON.stringify(payload)));
        response.emit('end');
      });
    };
    return fake;
  });
  // The service account files exist only in a pod.
  const read = mock.method(fs, 'readFileSync', () => Buffer.from('pem'));
  syncBuiltinESMExports();
  const server = createServer(handleControl);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    await run(`http://127.0.0.1:${(server.address() as AddressInfo).port}`, () => claim);
  } finally {
    request.mock.restore();
    read.mock.restore();
    syncBuiltinESMExports();
    server.close();
  }
}

const post = (url: string, body: object) => fetch(`${url}/sandboxes`, { method: 'POST', headers: identity, body: JSON.stringify(body) });

test('a sandbox request with render answers a renderAddress on the app host and remembers the request on the claim', async () => {
  await withLauncher(async (url, claim) => {
    const response = await post(url, { sha: SHA, observer: 'obs', render: true });
    const body = (await response.json()) as { id: string; address: string; renderAddress: string };
    assert.equal(response.status, 201);
    assert.equal(body.renderAddress, `${body.address.split(':')[0]}:${RENDER_PORT}`);
    assert.equal(claim()?.metadata.annotations['factory.example/render'], 'true');
    const again = (await (await fetch(`${url}/sandboxes/${body.id}`, { headers: identity })).json()) as { renderAddress: string };
    assert.equal(again.renderAddress, body.renderAddress);
  });
});

test('a sandbox request without render answers no renderAddress and leaves the claim as before', async () => {
  await withLauncher(async (url, claim) => {
    const body = (await (await post(url, { sha: SHA, observer: 'obs' })).json()) as object;
    assert.equal('renderAddress' in body, false);
    assert.equal('factory.example/render' in (claim()?.metadata.annotations ?? {}), false);
  });
});

test('a render that is not a boolean is refused', async () => {
  await withLauncher(async (url) => {
    const response = await post(url, { sha: SHA, observer: 'obs', render: 'yes' });
    assert.equal(response.status, 400);
  });
});
