import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';

Object.assign(process.env, {
  FACTORY_NAME: 't',
  ORCHESTRATOR: 'orchestrator',
  OBSERVERS: 'obs',
  CODE_REPO_DIR: '/nonexistent',
  FETCH_IMAGE: 'fetch',
  BUILD_IMAGE: 'build',
  BUILD_COMMAND: 'true',
  RUN_COMMAND: 'true',
});
const { start, sandboxes } = (await import('../docker.ts')).testing;
const { RENDER_PORT, APP_PORT } = await import('../sandbox.ts');
const { DEFAULT_BROWSER_IMAGE } = await import('../inspection.ts');

type Exit = { code: number; output: string };
const ok: Exit = { code: 0, output: '' };

async function listening(handler: http.RequestListener): Promise<{ server: http.Server; port: number }> {
  const server = http.createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { server, port: (server.address() as AddressInfo).port };
}

async function waitFor(condition: () => boolean): Promise<void> {
  for (let i = 0; i < 500 && !condition(); i++) await new Promise((resolve) => setTimeout(resolve, 20));
  assert.ok(condition(), 'condition not reached');
}

function fakes(appPort: number, renderPort: number, calls: string[][]) {
  return {
    docker: async (args: string[]): Promise<Exit> => {
      calls.push(args);
      if (args[0] === 'port') return { code: 0, output: `127.0.0.1:${args[2] === String(RENDER_PORT) ? renderPort : appPort}\n` };
      if (args[0] === 'inspect') return { code: 0, output: 'true 0' };
      return ok;
    },
    archive: () => ({ stdout: null, exit: Promise.resolve(ok) }),
  };
}

test('with render the sandbox is ready only once the renderer answers too, and the reply names the renderer', async () => {
  const gate = Promise.withResolvers<void>();
  let rendererAsked = false;
  const app = await listening((_, response) => response.end('app'));
  const renderer = await listening((_, response) => {
    rendererAsked = true;
    void gate.promise.then(() => response.end('render'));
  });
  const calls: string[][] = [];
  const deps = fakes(app.port, renderer.port, calls);
  try {
    const [, first] = start('a'.repeat(40), 'obs', deps, undefined, undefined, true);
    const id = (first as { id: string }).id;
    assert.ok('renderAddress' in first);
    await waitFor(() => rendererAsked);
    assert.notEqual(sandboxes.get(id)?.run, 'ready');
    gate.resolve();
    await waitFor(() => sandboxes.get(id)?.run === 'ready');
    const [, reply] = start('a'.repeat(40), 'obs', deps, undefined, undefined, true);
    assert.equal((reply as { renderAddress: string }).renderAddress, `127.0.0.1:${renderer.port}`);
    assert.equal((reply as { address: string }).address, `127.0.0.1:${app.port}`);
    const appRun = calls.find((args) => args[0] === 'run' && args.includes('--publish') && args.some((arg) => arg.endsWith('-run')));
    assert.ok(appRun?.includes(`127.0.0.1::${RENDER_PORT}`));
    const renderRun = calls.find((args) => args[0] === 'run' && args.includes(DEFAULT_BROWSER_IMAGE));
    assert.ok(renderRun?.includes('--detach'));
    const network = renderRun?.[renderRun.indexOf('--network') + 1] ?? '';
    assert.match(network, /^container:t-sb-.*-run$/);
    assert.ok(renderRun?.some((arg) => arg.startsWith('RENDER_APP_URL=') && arg.endsWith(`:${APP_PORT}`)));
  } finally {
    app.server.close();
    renderer.server.close();
    app.server.closeAllConnections();
    renderer.server.closeAllConnections();
  }
});

test('without render the containers and the reply are today\'s: no renderer, no renderAddress', async () => {
  const app = await listening((_, response) => response.end('app'));
  const calls: string[][] = [];
  const deps = fakes(app.port, 0, calls);
  try {
    const [, first] = start('b'.repeat(40), 'obs', deps);
    const id = (first as { id: string }).id;
    assert.equal('renderAddress' in first, false);
    await waitFor(() => sandboxes.get(id)?.run === 'ready');
    const [, reply] = start('b'.repeat(40), 'obs', deps);
    assert.equal('renderAddress' in reply, false);
    assert.equal(calls.some((args) => args.includes(DEFAULT_BROWSER_IMAGE)), false);
    assert.equal(calls.some((args) => args.includes(`127.0.0.1::${RENDER_PORT}`)), false);
  } finally {
    app.server.close();
    app.server.closeAllConnections();
  }
});
