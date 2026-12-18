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
// The launcher reads its environment when loaded, so it is imported after the environment is set.
const { start, startAppOn, destroy, sandboxes } = (await import('../docker.ts')).testing;

type Exit = { code: number; output: string };
const ok: Exit = { code: 0, output: '' };
const WAIT_STEPS = 500;
const WAIT_STEP_MS = 20;

async function waitFor(condition: () => boolean): Promise<void> {
  for (let i = 0; i < WAIT_STEPS && !condition(); i++) await new Promise((resolve) => setTimeout(resolve, WAIT_STEP_MS));
  assert.ok(condition(), 'condition not reached');
}

function fakes(appPort: number, calls: string[][]) {
  return {
    docker: async (args: string[]): Promise<Exit> => {
      calls.push(args);
      if (args[0] === 'port') return { code: 0, output: `127.0.0.1:${appPort}\n` };
      if (args[0] === 'inspect') return { code: 0, output: 'true 0' };
      return ok;
    },
    archive: () => ({ stdout: null, exit: Promise.resolve(ok) }),
  };
}

test('an app runs on its sandbox\'s volume, is answered again on a second ask, and goes before the volume', async () => {
  const server = http.createServer((_, response) => response.end('app'));
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const calls: string[][] = [];
  const deps = fakes((server.address() as AddressInfo).port, calls);
  try {
    const [, first] = start('d'.repeat(40), 'obs', deps);
    const id = (first as { id: string }).id;
    const base = sandboxes.get(id);
    assert.ok(base);
    assert.equal(startAppOn(base, 'a1', deps)[0], 409);
    await waitFor(() => base.run === 'ready');
    const [status, app] = startAppOn(base, 'a1', deps);
    assert.equal(status, 200);
    assert.equal((app as { id: string }).id, `${id}-app-a1`);
    await waitFor(() => sandboxes.get(`${id}-app-a1`)?.run === 'ready');
    assert.equal((startAppOn(base, 'a1', deps)[1] as { status: string }).status, 'ready');
    const runs = calls.filter((args) => args[0] === 'run' && args.includes('--detach'));
    assert.equal(runs.length, 2);
    assert.ok(runs[1].includes(`t-${id}-work:/work:ro,nocopy`));
    calls.length = 0;
    await destroy(id, deps);
    const removals = calls.map((args) => args.join(' '));
    const appGone = removals.indexOf(`rm --force t-${id}-app-a1-run`);
    assert.ok(appGone >= 0 && appGone < removals.indexOf(`volume rm --force t-${id}-work`));
    assert.equal(removals.filter((args) => args.startsWith('volume rm')).length, 1);
    assert.equal(sandboxes.has(`${id}-app-a1`), false);
    assert.equal(startAppOn(base, 'A 1', deps)[0], 400);
  } finally {
    server.close();
    server.closeAllConnections();
  }
});
