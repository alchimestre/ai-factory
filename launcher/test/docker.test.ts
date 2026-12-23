import { test, mock } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import type { spawn } from 'node:child_process';

Object.assign(process.env, {
  FACTORY_NAME: 't',
  ORCHESTRATOR: 'orchestrator',
  OBSERVERS: 'obs',
  CODE_REPO_DIR: '/nonexistent',
  FETCH_IMAGE: 'fetch',
  BUILD_IMAGE: 'build',
  BUILD_COMMAND: 'true',
  MUTATION_COMMAND: 'true',
  RUN_COMMAND: 'true',
  SANDBOX_ENV: JSON.stringify({ CACHE_PATH: '${BUILD_CACHE}/npm', REGISTRY: '${NPM_REGISTRY}' }),
});
const { sandboxes, start, destroy: destroyWith, runDocker } = (await import('../docker.ts')).testing;

type Exit = { code: number; output: string };
const ok: Exit = { code: 0, output: '' };
const RETRY_MS = 30_000;
const TTL_MS = 7_200_000;
let calls: string[][] = [];
// The fakes the module under test is given in place of docker and git.
let deps: { docker: (args: string[]) => Promise<Exit>; archive: () => { stdout: null; exit: Promise<Exit> } };
const destroy = (id: string) => destroyWith(id, deps);

type Handler = (args: string[]) => Exit | Promise<Exit> | undefined;
function stub(handler: Handler): void {
  calls = [];
  deps = {
    docker: async (args) => {
      calls.push(args);
      return (await handler(args)) ?? ok;
    },
    archive: () => ({ stdout: null, exit: Promise.resolve(ok) }),
  };
}

async function until(condition: () => boolean): Promise<void> {
  for (let i = 0; i < 1_000 && !condition(); i++) await new Promise((resolve) => setImmediate(resolve));
  assert.ok(condition(), 'condition not reached');
}

function begin(letter: string): string {
  const [, body] = start(letter.repeat(40), 'obs', deps);
  return (body as { id: string }).id;
}

const never = (): Promise<Exit> => new Promise(() => undefined);
const isFetchRun = (args: string[]) => args[0] === 'run' && args.includes('--interactive');
const isBuildRun = (args: string[]) => args[0] === 'run' && args.some((arg) => arg.endsWith('-build'));
const isAppRun = (args: string[]) => args[0] === 'run' && args.includes('--detach');
const removalsOf = (suffix: string) => calls.filter((args) => args[0] === 'rm' && args.at(-1)?.endsWith(suffix)).length;

test('deleting during fetch starts nothing more and removes the fetch container once its call returns', async () => {
  const gate = Promise.withResolvers<Exit>();
  stub((args) => (isFetchRun(args) ? gate.promise : undefined));
  const id = begin('a');
  await until(() => calls.some(isFetchRun));
  await destroy(id);
  assert.equal(sandboxes.has(id), false);
  const before = removalsOf('-fetch');
  gate.resolve(ok);
  await until(() => removalsOf('-fetch') > before);
  assert.equal(calls.some(isBuildRun), false);
  assert.equal(calls.some(isAppRun), false);
});

test('deleting during build removes the build container once its call returns and never starts the app', async () => {
  const gate = Promise.withResolvers<Exit>();
  stub((args) => (isBuildRun(args) ? gate.promise : undefined));
  const id = begin('b');
  await until(() => calls.some(isBuildRun));
  await destroy(id);
  const before = removalsOf('-build');
  gate.resolve(ok);
  await until(() => removalsOf('-build') > before);
  assert.equal(calls.some(isAppRun), false);
});

test('deleting while the app container is being created removes it afterwards', async () => {
  const gate = Promise.withResolvers<Exit>();
  stub((args) => (isAppRun(args) ? gate.promise : undefined));
  const id = begin('c');
  await until(() => calls.some(isAppRun));
  await destroy(id);
  const before = removalsOf('-run');
  gate.resolve(ok);
  await until(() => removalsOf('-run') > before);
  assert.equal(calls.some((args) => args[0] === 'port'), false);
});

test('destroy removes every container and the volume, and treats already-gone ones as removed', async () => {
  stub((args) => {
    if (isFetchRun(args)) return never();
    if (args[0] === 'rm') return { code: 1, output: 'Error: No such container: x' };
    if (args[0] === 'volume' && args[1] === 'rm') return { code: 1, output: 'Error: No such volume: x' };
    return undefined;
  });
  const id = begin('d');
  await until(() => calls.some(isFetchRun));
  await destroy(id);
  assert.equal(sandboxes.has(id), false);
  for (const suffix of ['-fetch', '-build', '-run']) assert.equal(removalsOf(suffix), 1);
  assert.ok(calls.some((args) => args[0] === 'volume' && args[1] === 'rm' && args.at(-1)?.endsWith('-work')));
});

test('a failed removal keeps the sandbox so a later destroy retries it', async () => {
  let failing = true;
  stub((args) => {
    if (isFetchRun(args)) return never();
    if (failing && args[0] === 'rm' && args.at(-1)?.endsWith('-run')) return { code: 1, output: 'Error: boom' };
    return undefined;
  });
  const id = begin('e');
  await until(() => calls.some(isFetchRun));
  await assert.rejects(destroy(id), /boom/);
  assert.equal(sandboxes.has(id), true);
  failing = false;
  await destroy(id);
  assert.equal(sandboxes.has(id), false);
});

test('a second destroy joins the one already running', async () => {
  const gate = Promise.withResolvers<Exit>();
  stub((args) => {
    if (isFetchRun(args)) return never();
    if (args[0] === 'rm' && args.at(-1)?.endsWith('-fetch')) return gate.promise;
    return undefined;
  });
  const id = begin('f');
  await until(() => calls.some(isFetchRun));
  const first = destroy(id);
  const second = destroy(id);
  gate.resolve(ok);
  await Promise.all([first, second]);
  assert.equal(removalsOf('-fetch'), 1);
});

test('the expiry timer retries a failed destroy until it succeeds', async () => {
  mock.timers.enable({ apis: ['setTimeout'] });
  try {
    let failing = true;
    stub((args) => {
      if (isFetchRun(args)) return never();
      if (failing && args[0] === 'rm' && args.at(-1)?.endsWith('-run')) return { code: 1, output: 'Error: boom' };
      return undefined;
    });
    const id = begin('1');
    await until(() => calls.some(isFetchRun));
    mock.timers.tick(TTL_MS);
    await until(() => removalsOf('-run') === 1);
    await until(() => !sandboxes.get(id)?.teardown);
    assert.equal(sandboxes.has(id), true);
    failing = false;
    await until(() => {
      mock.timers.tick(RETRY_MS);
      return !sandboxes.has(id);
    });
  } finally {
    mock.timers.reset();
  }
});

function hangingSpawn() {
  const killed: string[] = [];
  const child = Object.assign(new EventEmitter(), { stdout: null, stderr: null, stdin: null, kill: (signal: string) => killed.push(signal) });
  return { killed, spawnFn: (() => child) as unknown as typeof spawn };
}

test('a docker call without its own deadline is killed and rejects naming the command once its deadline passes', async () => {
  const { killed, spawnFn } = hangingSpawn();
  const started = Date.now();
  await assert.rejects(runDocker(['volume', 'create', 'v'], { timeoutMs: 20 }, spawnFn), /docker volume create timed out after 20 ms/);
  assert.ok(Date.now() - started < 1_000);
  assert.deepEqual(killed, ['SIGKILL']);
});

test('a docker call that finishes before its deadline resolves with its exit and is not killed', async () => {
  const { killed, spawnFn } = hangingSpawn();
  const result = runDocker(['run', 'x'], { timeoutMs: 1_000 }, spawnFn);
  setImmediate(() => spawnFn('docker', []).emit('close', 0));
  assert.deepEqual(await result, { code: 0, output: '' });
  assert.deepEqual(killed, []);
});

const cacheMount = 't-build-cache:/build-cache';
const isCacheCreate = (args: string[]) => args[0] === 'volume' && args[1] === 'create' && args.at(-1) === 't-build-cache';

test('fetch and build containers mount the labelled build cache, created before either starts, and sandbox env can name it', async () => {
  stub((args) => (isAppRun(args) ? never() : undefined));
  begin('3');
  await until(() => calls.some(isAppRun));
  const fetch = calls.find(isFetchRun) ?? [];
  const build = calls.find(isBuildRun) ?? [];
  for (const args of [fetch, build]) assert.ok(args.includes(cacheMount));
  assert.ok(build.includes('CACHE_PATH=/build-cache/npm'));
  assert.equal(build.some((arg) => arg.startsWith('REGISTRY=')), false, 'no npm cache runs locally, so an entry naming it is left out');
  const create = calls.findIndex(isCacheCreate);
  assert.ok(create >= 0 && create < calls.indexOf(fetch));
  assert.deepEqual(calls[create].slice(0, 4), ['volume', 'create', '--label', 'factory.local=t']);
  assert.equal(calls.filter(isCacheCreate).length, 1);
});

test('build and app containers drop capabilities, forbid new privileges, limit processes and reap orphans', async () => {
  stub((args) => (isAppRun(args) ? never() : undefined));
  begin('5');
  await until(() => calls.some(isAppRun));
  const { PIDS_LIMIT } = await import('../docker.ts');
  for (const args of [calls.find(isBuildRun) ?? [], calls.find(isAppRun) ?? []]) {
    const at = (flag: string) => args[args.indexOf(flag) + 1];
    assert.equal(at('--cap-drop'), 'ALL');
    assert.equal(at('--security-opt'), 'no-new-privileges');
    assert.equal(at('--pids-limit'), String(PIDS_LIMIT));
    assert.ok(args.includes('--init'));
  }
});

test('a tagged sandbox puts the tag in its id and its docker names', async () => {
  stub(() => undefined);
  const [, body] = start('7'.repeat(40), 'obs', deps, 'f0-login');
  const { id } = body as { id: string };
  assert.ok(id.endsWith('-f0-login'));
  await until(() => calls.some(isFetchRun));
  assert.ok(calls.some((args) => args.some((arg) => arg.includes('-f0-login'))));
  await destroy(id);
});

test('an invalid tag is refused and creates nothing', () => {
  stub(() => undefined);
  const before = sandboxes.size;
  for (const tag of ['', 'Upper', 'a_b', '-a', 'a-', 'a'.repeat(21)]) {
    const [status] = start('8'.repeat(40), 'obs', deps, tag);
    assert.equal(status, 400);
  }
  assert.equal(sandboxes.size, before);
  assert.deepEqual(calls, []);
});

test('a failed cache volume create fails the sandbox naming the volume and starts no container', async () => {
  stub((args) => (isCacheCreate(args) ? { code: 1, output: 'boom' } : undefined));
  const id = begin('4');
  await until(() => sandboxes.get(id)?.fetch === 'failed');
  assert.match(sandboxes.get(id)?.failureLog ?? '', /t-build-cache/);
  assert.equal(calls.some((args) => args[0] === 'run'), false);
});

test('a failed volume create fails the sandbox with its error, starts no container, and the expiry still cleans up', async () => {
  mock.timers.enable({ apis: ['setTimeout'] });
  try {
    stub((args) => (args[0] === 'volume' && args[1] === 'create' ? { code: 1, output: 'Error: volume boom' } : undefined));
    const id = begin('2');
    await until(() => sandboxes.get(id)?.fetch === 'failed');
    assert.match(sandboxes.get(id)?.failureLog ?? '', /volume boom/);
    assert.equal(calls.some((args) => args[0] === 'run'), false);
    mock.timers.tick(TTL_MS);
    await until(() => !sandboxes.has(id));
    assert.ok(calls.some((args) => args[0] === 'volume' && args[1] === 'rm'));
  } finally {
    mock.timers.reset();
  }
});

test('a sandbox given a base commit extracts it beside the work tree after the commit, from its own archive', async () => {
  const archived: string[] = [];
  stub(() => undefined);
  deps.archive = ((sha: string) => (archived.push(sha), { stdout: null, exit: Promise.resolve(ok) })) as typeof deps.archive;
  const [, body] = start('e'.repeat(40), 'obs', deps, undefined, 'f'.repeat(40));
  await until(() => calls.some(isBuildRun));
  assert.deepEqual(archived, ['e'.repeat(40), 'f'.repeat(40)]);
  const fetches = calls.filter(isFetchRun);
  assert.equal(fetches.length, 2);
  assert.match(fetches[1].at(-1) ?? '', /mkdir \/work\/\.factory-base && tar x -C \/work\/\.factory-base/);
  await destroy((body as { id: string }).id);
});

test('a base commit whose archive fails fails the fetch and starts no build', async () => {
  stub(() => undefined);
  deps.archive = ((sha: string) => ({ stdout: null, exit: Promise.resolve(sha.startsWith('b') ? { code: 128, output: 'bad object' } : ok) })) as typeof deps.archive;
  const [, body] = start('c'.repeat(40), 'obs', deps, undefined, 'b'.repeat(40));
  const sandbox = sandboxes.get((body as { id: string }).id);
  await until(() => sandbox?.fetch === 'failed');
  assert.match(sandbox?.failureLog ?? '', /bad object/);
  assert.equal(calls.some(isBuildRun), false);
  await destroy((body as { id: string }).id);
});

test('a sandbox without a base commit extracts one archive, and a malformed base is refused', () => {
  stub(() => undefined);
  const [, body] = start('d'.repeat(40), 'obs', deps);
  assert.equal(calls.filter(isFetchRun).length <= 1, true);
  void destroy((body as { id: string }).id);
  const [status, refusal] = start('d'.repeat(40), 'obs', deps, undefined, 'not-a-sha');
  assert.equal(status, 400);
  assert.match((refusal as { error: string }).error, /base must be a full 40-character commit id/);
});
