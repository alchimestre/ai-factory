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
  RENDERER_GRACE_MS: '50',
});
const { createServer } = await import('../../agent/service.ts');
const { handleControl } = (await import('../launcher.ts')).testing;

const identity = { 'x-factory-caller': 'orchestrator', 'x-factory-token': 'secret' };
const SHA = 'd'.repeat(40);
const complete = { status: { conditions: [{ type: 'Complete', status: 'True' }] } };

// A Kubernetes holding one render claim, its finished fetch and build, and a run pod whose container statuses the test sets.
async function withLauncher(statuses: object[], run: (url: string) => Promise<void>): Promise<void> {
  let claim: object | undefined;
  const request = mock.method(https, 'request', (options: { method: string; path: string }, callback: (response: EventEmitter) => void) => {
    const fake = new EventEmitter() as EventEmitter & { end: (body?: string) => void };
    fake.end = (body?: string) => {
      let status = 200;
      let payload: unknown = { items: [] };
      if (options.path.includes('/statefulsets/')) payload = { spec: { replicas: 1 } };
      else if (options.method === 'POST' && options.path.endsWith('/persistentvolumeclaims')) {
        claim = JSON.parse(body ?? '{}');
        status = 201;
        payload = claim;
      } else if (options.path.includes('/persistentvolumeclaims/')) payload = claim;
      else if (options.path.includes('/jobs')) payload = { items: ['fetch', 'build'].map((phase) => ({ metadata: { name: `${(claim as { metadata: { name: string } }).metadata.name}-${phase}` }, ...complete })) };
      else if (options.path.includes('/log')) payload = 'npm ERR! no network';
      else if (options.path.includes('/pods')) payload = { items: [{ metadata: { name: `${(claim as { metadata: { name: string } }).metadata.name}-run` }, status: { phase: 'Running', containerStatuses: statuses } }] };
      const response = Object.assign(new EventEmitter(), { statusCode: status });
      queueMicrotask(() => {
        callback(response);
        response.emit('data', Buffer.from(typeof payload === 'string' ? payload : JSON.stringify(payload)));
        response.emit('end');
      });
    };
    return fake;
  });
  const read = mock.method(fs, 'readFileSync', () => Buffer.from('pem'));
  syncBuiltinESMExports();
  const server = createServer(handleControl);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    await run(`http://127.0.0.1:${(server.address() as AddressInfo).port}`);
  } finally {
    request.mock.restore();
    read.mock.restore();
    syncBuiltinESMExports();
    server.close();
  }
}

type Reply = { id: string; status: string; renderAddress?: string };
const create = async (url: string, sha: string): Promise<Reply> => (await (await fetch(`${url}/sandboxes`, { method: 'POST', headers: identity, body: JSON.stringify({ sha, observer: 'obs', render: true }) })).json()) as Reply;
const get = async (url: string, id: string): Promise<Reply> => (await (await fetch(`${url}/sandboxes/${id}`, { headers: identity })).json()) as Reply;

test('a renderer that exited leaves the sandbox ready without renderAddress and logs renderer failed with its log', async () => {
  const logged = mock.method(console, 'log', () => undefined);
  try {
    await withLauncher([{ name: 'app', ready: true }, { name: 'render', ready: false, state: { terminated: { exitCode: 1 } } }], async (url) => {
      const { id } = await create(url, SHA);
      const reply = await get(url, id);
      assert.equal(reply.status, 'ready');
      assert.equal('renderAddress' in reply, false);
      await get(url, id);
      const lines = logged.mock.calls.map((call) => String(call.arguments[0])).filter((text) => text.includes('renderer failed'));
      assert.equal(lines.length, 1);
      assert.ok(lines[0].includes('npm ERR! no network'));
    });
  } finally {
    logged.mock.restore();
  }
});

test('a renderer that never answers is waited for, then given up after the limit', async () => {
  const logged = mock.method(console, 'log', () => undefined);
  try {
    await withLauncher([{ name: 'app', ready: true }, { name: 'render', ready: false }], async (url) => {
      const { id } = await create(url, 'e'.repeat(40));
      const waiting = await get(url, id);
      assert.equal(waiting.status, 'starting');
      assert.ok(waiting.renderAddress);
      await new Promise((resolve) => setTimeout(resolve, 80));
      const given = await get(url, id);
      assert.equal(given.status, 'ready');
      assert.equal('renderAddress' in given, false);
      assert.ok(logged.mock.calls.some((call) => String(call.arguments[0]).includes('renderer failed')));
    });
  } finally {
    logged.mock.restore();
  }
});

test('a renderer that answered leaves the sandbox ready with its renderAddress', async () => {
  await withLauncher([{ name: 'app', ready: true }, { name: 'render', ready: true }], async (url) => {
    const { id } = await create(url, 'f'.repeat(40));
    const reply = await get(url, id);
    assert.equal(reply.status, 'ready');
    assert.ok(reply.renderAddress);
  });
});
