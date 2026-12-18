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
// The launcher reads its environment when loaded, so it is imported after the environment is set.
const { createServer } = await import('../../agent/service.ts');
const { handleControl } = (await import('../launcher.ts')).testing;
const { OWNER_LABEL } = await import('../sandbox.ts');

const identity = { 'x-factory-caller': 'orchestrator', 'x-factory-token': 'secret' };
const SHA = 'c'.repeat(40);
const NODE = 'node-1';
const HTTP_CREATED = 201;
const HTTP_NOT_FOUND = 404;

type Labelled = { metadata: { name: string; labels: Record<string, string> } };
type Call = { method: string; path: string; body?: Labelled & { spec?: Record<string, unknown> } };
type Answer = { status: number; payload: object };

// Answers as a Kubernetes holding one claim and, when `baseReady`, that claim's ready run pod on NODE.
function kubeAnswer(call: Call, claims: Labelled[], baseReady: boolean): Answer {
  const podName = /\/pods\/([^/?]+)$/.exec(call.path)?.[1];
  if (call.path.includes('/statefulsets/')) return { status: 200, payload: { spec: { replicas: 1 } } };
  if (call.method === 'POST') {
    if (call.path.endsWith('/persistentvolumeclaims') && call.body) claims.push(call.body);
    return { status: HTTP_CREATED, payload: call.body ?? {} };
  }
  if (call.path.includes('/persistentvolumeclaims/')) return { status: 200, payload: claims[0] };
  if (podName === undefined) return { status: 200, payload: { items: [] } };
  if (!baseReady || podName !== `${claims[0]?.metadata.name}-run`) return { status: HTTP_NOT_FOUND, payload: { message: 'not found' } };
  return { status: 200, payload: { metadata: { name: podName }, spec: { nodeName: NODE }, status: { phase: 'Running', containerStatuses: [{ name: 'app', ready: true }] } } };
}

async function withLauncher(baseReady: boolean, run: (url: string, calls: Call[]) => Promise<void>): Promise<void> {
  const calls: Call[] = [];
  const claims: Labelled[] = [];
  const request = mock.method(https, 'request', (options: { method: string; path: string }, callback: (response: EventEmitter) => void) => {
    const fake = new EventEmitter() as EventEmitter & { end: (body?: string) => void };
    fake.end = (body?: string) => {
      const call = { method: options.method, path: options.path, ...(body && { body: JSON.parse(body) }) };
      calls.push(call);
      const { status, payload } = kubeAnswer(call, claims, baseReady);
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
    await run(`http://127.0.0.1:${(server.address() as AddressInfo).port}`, calls);
  } finally {
    request.mock.restore();
    read.mock.restore();
    syncBuiltinESMExports();
    server.close();
  }
}

async function startSandbox(url: string): Promise<string> {
  const response = await fetch(`${url}/sandboxes`, { method: 'POST', headers: identity, body: JSON.stringify({ sha: SHA, observer: 'obs' }) });
  return ((await response.json()) as { id: string }).id;
}

const askApp = (url: string, id: string, name: unknown) => fetch(`${url}/sandboxes/${id}/apps`, { method: 'POST', headers: identity, body: JSON.stringify({ name }) });

test('an app on a ready sandbox runs its build on the build node, owned by the sandbox, and is removed with it', async () => {
  await withLauncher(true, async (url, calls) => {
    const id = await startSandbox(url);
    const response = await askApp(url, id, 'a1');
    const body = (await response.json()) as { id: string; status: string; address: string };
    assert.equal(response.status, 200);
    assert.equal(body.id, `${id}-app-a1`);
    assert.equal(body.status, 'starting');
    assert.equal(body.address, `${id}-app-a1.sandboxes.svc:8080`);
    const created = calls.filter((call) => call.method === 'POST' && call.body?.metadata.name.startsWith(`${id}-app-a1`));
    assert.deepEqual(created.map((call) => call.body?.metadata.name), [`${id}-app-a1`, `${id}-app-a1-observer`, `${id}-app-a1-run`]);
    assert.ok(created.every((call) => call.body?.metadata.labels[OWNER_LABEL] === id));
    const pod = JSON.stringify(created[2].body?.spec);
    assert.ok(pod.includes(`"claimName":"${id}"`));
    assert.ok(pod.includes(`"values":["${NODE}"]`));
    calls.length = 0;
    await fetch(`${url}/sandboxes/${id}`, { method: 'DELETE', headers: identity });
    const listed = calls.filter((call) => call.method === 'GET').map((call) => decodeURIComponent(call.path));
    assert.match(listed[0], new RegExp(`/pods\\?labelSelector=${OWNER_LABEL}=${id}$`));
  });
});

test('an app is refused on a sandbox that is not serving, and a malformed name is refused', async () => {
  await withLauncher(false, async (url) => {
    const id = await startSandbox(url);
    assert.equal((await askApp(url, id, 'a1')).status, 409);
    assert.equal((await askApp(url, id, 'A 1')).status, 400);
    assert.equal((await askApp(url, id, 1)).status, 400);
  });
});
