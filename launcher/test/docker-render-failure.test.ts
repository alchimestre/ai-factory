import { test, mock } from 'node:test';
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
  SANDBOX_ENV: JSON.stringify({ npm_config_cache: '/build-cache/npm' }),
});
const { start, sandboxes } = (await import('../docker.ts')).testing;
const { RENDER_PORT } = await import('../sandbox.ts');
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

function fakes(appPort: number, renderPort: number, calls: string[][], rendererRunning: boolean) {
  return {
    rendererGraceMs: 5,
    docker: async (args: string[]): Promise<Exit> => {
      calls.push(args);
      if (args[0] === 'port') return { code: 0, output: `127.0.0.1:${args[2] === String(RENDER_PORT) ? renderPort : appPort}\n` };
      if (args[0] === 'inspect') return { code: 0, output: args.at(-1)?.endsWith('-render') && !rendererRunning ? 'false' : 'true 0' };
      if (args[0] === 'logs') return { code: 0, output: args.at(-1)?.endsWith('-render') ? 'npm ERR! boom' : 'app log' };
      return ok;
    },
    archive: () => ({ stdout: null, exit: Promise.resolve(ok) }),
  };
}

async function closed(...servers: http.Server[]): Promise<void> {
  for (const server of servers) {
    server.close();
    server.closeAllConnections();
  }
}

test('the renderer env is passed after the sandbox env, so its /tmp npm cache wins', async () => {
  const app = await listening((_, response) => response.end('app'));
  const calls: string[][] = [];
  const deps = fakes(app.port, 1, calls, true);
  try {
    const [, first] = start('d'.repeat(40), 'obs', deps, undefined, undefined, true);
    await waitFor(() => sandboxes.get((first as { id: string }).id)?.run === 'ready');
    const run = calls.find((args) => args[0] === 'run' && args.includes(DEFAULT_BROWSER_IMAGE)) ?? [];
    const values = run.filter((_, index) => run[index - 1] === '--env' || run[index - 1] === '-e');
    const sandboxValue = values.indexOf('npm_config_cache=/build-cache/npm');
    const renderValue = values.findIndex((value) => value.startsWith('npm_config_cache=/tmp/'));
    assert.ok(sandboxValue >= 0 && renderValue > sandboxValue);
  } finally {
    await closed(app.server);
  }
});

test('a renderer that exited leaves the sandbox ready without renderAddress and logs renderer failed with its log', async () => {
  const app = await listening((_, response) => response.end('app'));
  const logged = mock.method(console, 'log', () => undefined);
  const calls: string[][] = [];
  const deps = fakes(app.port, 1, calls, false);
  try {
    const [, first] = start('e'.repeat(40), 'obs', deps, undefined, undefined, true);
    const id = (first as { id: string }).id;
    await waitFor(() => sandboxes.get(id)?.run === 'ready');
    const [, reply] = start('e'.repeat(40), 'obs', deps, undefined, undefined, true);
    assert.equal((reply as { status: string }).status, 'ready');
    assert.equal('renderAddress' in reply, false);
    const line = logged.mock.calls.map((call) => String(call.arguments[0])).find((text) => text.includes('renderer failed'));
    assert.ok(line?.includes('npm ERR! boom'));
    assert.equal(calls.some((args) => args[0] === 'rm' || args[0] === 'stop' || args[0] === 'kill'), false);
  } finally {
    logged.mock.restore();
    await closed(app.server);
  }
});

test('a renderer that never answers is given up after the limit and the sandbox is ready without renderAddress', async () => {
  const app = await listening((_, response) => response.end('app'));
  const renderer = await listening(() => undefined);
  const logged = mock.method(console, 'log', () => undefined);
  const deps = fakes(app.port, renderer.port, [], true);
  try {
    const [, first] = start('f'.repeat(40), 'obs', deps, undefined, undefined, true);
    const id = (first as { id: string }).id;
    await waitFor(() => sandboxes.get(id)?.run === 'ready');
    const [, reply] = start('f'.repeat(40), 'obs', deps, undefined, undefined, true);
    assert.equal('renderAddress' in reply, false);
    assert.ok(logged.mock.calls.some((call) => String(call.arguments[0]).includes('renderer failed')));
  } finally {
    logged.mock.restore();
    await closed(app.server, renderer.server);
  }
});
