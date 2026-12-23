// The local binding's launcher: launcher.ts's control API, with Docker containers and volumes in place of pods and claims.
import { type ChildProcess, spawn } from 'node:child_process';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { randomUUID } from 'node:crypto';
import { connect } from 'node:net';
import { dirname, join } from 'node:path';
import type { Readable } from 'node:stream';
import { setTimeout as sleep } from 'node:timers/promises';
import {
  callerName, createServer, HTTP_ACCEPTED, HTTP_BAD_REQUEST, HTTP_CREATED, HTTP_FORBIDDEN, HTTP_INTERNAL_ERROR, HTTP_METHOD_NOT_ALLOWED, HTTP_NOT_FOUND, HTTP_OK, listen, logger, readJson, reply, required,
} from '../agent/service.ts';
import { AGENT_PORT } from '../agent/shared.ts';
import {
  APP_PORT, appError, appIdOf, RENDER_PORT, RENDERER_GRACE_MS, BASE_DIR, BUILD_DEADLINE_SECONDS, CACHE_DIR, BUILD_LOG_TAIL_BYTES, buildScript, DEFAULT_TTL_SECONDS, dockerLimits, expandEnv, FETCH_DEADLINE_SECONDS, HTTP_NOT_SERVING, MS_PER_SECOND, notServingMessage, runScript, SANDBOX_UID, deadlineReport, type TimedLine, type Sandbox, sandboxId, sandboxStatus, startError,
} from './sandbox.ts';
import { loadOverrides, mergeOverrides } from '../deploy/project-sandbox.ts';
import { type Exit, LABEL_KEY } from '../deploy/destroy.ts';
import { createTail } from './tail.ts';
import { renderEnv } from './renderer.ts';
import {
  browserCommand, browserEnv, BUDGET_EXIT_CODE, DEFAULT_BROWSER_IMAGE, INSPECTION_DEADLINE_MS, InspectionError, InspectionTimeout, inspectionStatus, MAX_OUTPUT_BYTES, OutputTooLarge, parseInspections, parsePaths, TOTAL_DEADLINE_MS,
} from './inspection.ts';

const CONTROL_PORT = AGENT_PORT;
const READY_POLL_MS = 1_000;
const PROBE_TIMEOUT_MS = 2_000;
const RETRY_TEARDOWN_MS = 30_000;
const WORK_DIR = '/work';
const LOOPBACK = '127.0.0.1';
export const PIDS_LIMIT = 512;

// `owner`: the sandbox whose build a second app runs on, read-only from that sandbox's volume.
type LocalSandbox = Sandbox & { failureLog?: string; port?: number; renderPort?: number; renderFailed?: boolean; teardown?: Promise<void>; owner?: LocalSandbox };
const DEFAULT_DOCKER_TIMEOUT_MS = 60_000;
type DockerOptions = { deadlineSeconds?: number; container?: string; input?: Readable; timeoutMs?: number };
const MAX_TIMED_LINES = 1_000;
type DeadlineExit = Exit & { deadline: true; startMs: number; stopMs: number; lines: TimedLine[] };
type Archive = { stdout: Readable | null; exit: Promise<Exit> };
// The side effects: the docker command runner and the git archive of a commit. Functions take them as a parameter, defaulting to the real ones; tests pass fakes.
// rendererGraceMs: how long a renderer that has not answered is given once the app has; tests set a few ms.
export type Deps = { docker: (args: string[], options?: DockerOptions) => Promise<Exit>; archive: (sha: string) => Archive; rendererGraceMs?: number };
const realDeps: Deps = { docker: runDocker, archive: gitArchive };

const factory = required('FACTORY_NAME');
const config = {
  orchestrator: required('ORCHESTRATOR'),
  observers: new Set(required('OBSERVERS').split(',')),
  label: `${LABEL_KEY}=${factory}`,
  codeRepo: required('CODE_REPO_DIR'),
  ttlSeconds: Number(process.env.TTL_SECONDS ?? DEFAULT_TTL_SECONDS),
  fetchImage: required('FETCH_IMAGE'),
  buildImage: required('BUILD_IMAGE'),
  runImage: process.env.RUN_IMAGE || required('BUILD_IMAGE'),
  buildCommand: required('BUILD_COMMAND'),
  mutationCommand: process.env.MUTATION_COMMAND || undefined,
  runCommand: required('RUN_COMMAND'),
  browserImage: process.env.BROWSER_IMAGE || DEFAULT_BROWSER_IMAGE,
  env: expandEnv(JSON.parse(process.env.SANDBOX_ENV ?? '{}') as Record<string, string>, { BUILD_CACHE: CACHE_DIR }),
  buildDeadlineSeconds: Number(process.env.BUILD_DEADLINE_SECONDS ?? BUILD_DEADLINE_SECONDS),
  limits: dockerLimits(JSON.parse(process.env.SANDBOX_RESOURCES ?? '{}') as object),
};
const cacheVolume = `${factory}-build-cache`;
const sandboxes = new Map<string, LocalSandbox>();
const log = logger('launcher');

export const testing = { sandboxes, start, startAppOn, destroy, runDocker, inspect: inspectReply, runBrowser, browserArgs, sandboxArgs };
if (import.meta.main) {
  await removeLeftovers();
  const server = createServer((request, response) => handle(request, response));
  listen(server, CONTROL_PORT, () => log('started', { orchestrator: config.orchestrator }));
  process.on('SIGTERM', () => void Promise.allSettled([...sandboxes.keys()].map((id) => destroy(id))).then(() => process.exit(0)));
}

async function handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
  const caller = callerName(request);
  if (caller !== config.orchestrator) return reply(response, HTTP_FORBIDDEN, { error: `caller ${caller} is not the orchestrator` });
  const [, collection, id, action] = new URL(request.url ?? '/', 'http://launcher').pathname.split('/');
  if (collection !== 'sandboxes') return reply(response, HTTP_NOT_FOUND, { error: 'unknown path' });
  if (request.method === 'POST' && !id) {
    const { sha, observer, tag, base, render } = await readJson<{ sha: string; observer: string; tag?: string; base?: string; render?: unknown }>(request);
    if (render !== undefined && typeof render !== 'boolean') return reply(response, HTTP_BAD_REQUEST, { error: 'render must be a boolean' });
    const [status, body] = start(sha, observer, realDeps, tag, base, render);
    return reply(response, status, body);
  }
  const sandbox = id ? sandboxes.get(id) : undefined;
  if (request.method === 'POST' && id && action === 'inspections') {
    const [status, body] = await inspectReply(sandbox, await readJson<{ paths?: unknown }>(request));
    return reply(response, status, body);
  }
  if (id && !sandbox) return reply(response, HTTP_NOT_FOUND, { error: `no sandbox ${id}` });
  if (request.method === 'POST' && sandbox && action === 'apps') {
    const [status, body] = startAppOn(sandbox, (await readJson<{ name?: unknown }>(request)).name);
    return reply(response, status, body);
  }
  if (request.method === 'GET' && sandbox) return reply(response, HTTP_OK, describe(sandbox));
  if (request.method === 'DELETE' && sandbox) {
    try {
      await destroy(sandbox.id);
    } catch (error) {
      return reply(response, HTTP_INTERNAL_ERROR, { error: (error as Error).message });
    }
    return reply(response, HTTP_ACCEPTED, { id, status: 'destroying' });
  }
  reply(response, HTTP_METHOD_NOT_ALLOWED, { error: 'method not allowed' });
}

type BrowserExit = Exit & { stderr?: string };
type BrowserRunner = (args: string[], timeoutMs: number) => Promise<BrowserExit>;

// The inspection's answer as a status and body: an InspectionError carries its status, any other failure is a 500.
async function inspectReply(sandbox: LocalSandbox | undefined, body: { paths?: unknown }, run: BrowserRunner = runBrowser, image = config.browserImage): Promise<[number, object]> {
  try {
    return [HTTP_OK, await inspect(sandbox, body, run, image)];
  } catch (error) {
    return [error instanceof InspectionError ? error.status : HTTP_INTERNAL_ERROR, { error: (error as Error).message }];
  }
}

// The browser joins the app container's network and opens the app at its own loopback; its container is removed whatever happens.
async function inspect(sandbox: LocalSandbox | undefined, body: { paths?: unknown }, run: BrowserRunner, image: string): Promise<object> {
  if (!sandbox) throw new InspectionError(HTTP_NOT_FOUND, 'no such sandbox');
  const paths = parsePaths(body);
  if (typeof paths === 'string') throw new InspectionError(HTTP_BAD_REQUEST, paths);
  if (sandbox.run !== 'ready') throw new InspectionError(HTTP_NOT_SERVING, notServingMessage(sandbox.id));
  const name = `${containerOf(sandbox)}-inspect-${randomUUID().slice(0, 8)}`;
  const env = Object.entries(browserEnv(`http://127.0.0.1:${APP_PORT}`, paths)).flatMap(([key, value]) => ['--env', `${key}=${value}`]);
  const args = browserArgs(name, `container:${containerOf(sandbox)}-run`, env, image);
  try {
    // The install runs first, outside the inspection budget; the script's own 60 s timer starts after it.
    const exit = await run(args, TOTAL_DEADLINE_MS);
    if (exit.code === BUDGET_EXIT_CODE) throw new InspectionTimeout(`the inspection took longer than ${INSPECTION_DEADLINE_MS / MS_PER_SECOND} s`);
    if (exit.code !== 0) throw new Error(`the browser failed: ${tail(exit.stderr ?? exit.output)}`);
    return parseInspections(exit.output);
  } catch (error) {
    const status = inspectionStatus(error);
    if (status) throw new InspectionError(status, (error as Error).message);
    throw error;
  } finally {
    await run(['rm', '--force', name], DEFAULT_DOCKER_TIMEOUT_MS).catch((error: Error) => log('browser removal failed', { name, error: error.message }));
  }
}

// The browser runs with the build and run containers' isolation; HOME is /tmp so npm's cache and config stay writable for the non-root user.
export function browserArgs(name: string, network: string, env: string[], image: string): string[] {
  return ['run', ...sandboxArgs(name), '-e', 'HOME=/tmp', '--network', network, '--shm-size', '1g', ...env, image, 'sh', '-c', browserCommand(image)];
}

// Runs `docker` with its whole standard output, killing it after timeoutMs. A rejection is a timeout or a docker that did not start.
function runBrowser(args: string[], timeoutMs: number, spawnFn: typeof spawn = spawn): Promise<BrowserExit> {
  const child = spawnFn('docker', args, { stdio: ['ignore', 'pipe', 'pipe'] });
  const stdout: Buffer[] = [];
  let size = 0;
  const errors = createTail(BUILD_LOG_TAIL_BYTES);
  const { promise, resolve, reject } = Promise.withResolvers<BrowserExit>();
  child.stdout?.on('data', (chunk: Buffer) => {
    size += chunk.length;
    if (size > MAX_OUTPUT_BYTES) {
      stdout.length = 0;
      child.kill('SIGKILL');
      return reject(new OutputTooLarge());
    }
    stdout.push(chunk);
  });
  child.stderr?.on('data', (chunk: Buffer) => errors.push(chunk));
  const limit = setTimeout(() => {
    child.kill('SIGKILL');
    reject(new InspectionTimeout(`the browser took longer than ${timeoutMs / MS_PER_SECOND} s`));
  }, timeoutMs);
  child.once('error', (error) => resolve({ code: -1, output: '', stderr: String(error) }));
  child.once('close', (code) => resolve({ code: code ?? -1, output: Buffer.concat(stdout).toString('utf8'), stderr: errors.toString() }));
  return promise.finally(() => clearTimeout(limit));
}

function start(sha: string | undefined, observer: string | undefined, deps: Deps = realDeps, tag?: string, base?: string, render?: boolean): [number, object] {
  const refused = startError({ sha, observer, tag, base }, config.observers);
  if (refused) return [HTTP_BAD_REQUEST, { error: refused }];
  const id = sandboxId(sha as string, observer as string, tag);
  const existing = sandboxes.get(id);
  if (existing) return [HTTP_CREATED, describe(existing)];
  const ttlMs = config.ttlSeconds * MS_PER_SECOND;
  const sandbox: LocalSandbox = { id, sha: sha as string, base, observer: observer as string, expiresAt: Date.now() + ttlMs, ...(render === true && { render: true }) };
  sandboxes.set(id, sandbox);
  armExpiry(sandbox, ttlMs, deps);
  log('sandbox requested', { id, sha, observer });
  void prepare(sandbox, deps).catch((error: Error) => {
    log('sandbox step failed', { id, error: error.message });
    Object.assign(sandbox, { run: 'failed', failureLog: error.message });
  });
  return [HTTP_CREATED, describe(sandbox)];
}

// A second app on a ready sandbox's build; asking again answers its state.
function startAppOn(owner: LocalSandbox, name: unknown, deps: Deps = realDeps): [number, object] {
  if (typeof name !== 'string') return [HTTP_BAD_REQUEST, { error: 'name must be a string' }];
  const refused = appError(owner.id, name);
  if (refused) return [HTTP_BAD_REQUEST, { error: refused }];
  const id = appIdOf(owner.id, name);
  const existing = sandboxes.get(id);
  if (existing) return [HTTP_OK, describe(existing)];
  if (owner.run !== 'ready' || owner.deleting) return [HTTP_NOT_SERVING, { error: notServingMessage(owner.id) }];
  const app: LocalSandbox = { id, sha: owner.sha, observer: owner.observer, expiresAt: owner.expiresAt, owner, fetch: 'succeeded', build: 'succeeded', ...(owner.render && { render: true }) };
  sandboxes.set(id, app);
  log('app requested', { id });
  void startApp(app, deps, runSettings()).catch((error: Error) => {
    log('sandbox step failed', { id, error: error.message });
    Object.assign(app, { run: 'failed', failureLog: error.message });
  });
  return [HTTP_OK, describe(app)];
}

function describe(sandbox: LocalSandbox) {
  const { id, sha, observer, fetch, build, run, failureLog, port, renderPort, renderFailed, expiresAt } = sandbox;
  const body = { id, sha, observer, status: sandboxStatus(sandbox), phases: { fetch, build, run }, failureLog, address: port ? `${LOOPBACK}:${port}` : '', expiresAt };
  return sandbox.render && !renderFailed ? { ...body, renderAddress: renderPort ? `${LOOPBACK}:${renderPort}` : '' } : body;
}

// A failed destroy leaves the sandbox in the map, so the timer fires again until every removal has succeeded.
function armExpiry(sandbox: LocalSandbox, delayMs: number, deps: Deps): void {
  setTimeout(() => {
    if (sandboxes.get(sandbox.id) !== sandbox) return;
    destroy(sandbox.id, deps).catch((error: Error) => {
      log('sandbox removal failed', { id: sandbox.id, error: error.message });
      armExpiry(sandbox, RETRY_TEARDOWN_MS, deps);
    });
  }, delayMs).unref();
}

// After a docker call returns: a deleted sandbox stops here, and whatever that call created is removed.
async function cancelled(sandbox: LocalSandbox, deps: Deps): Promise<boolean> {
  if (!sandbox.deleting) return false;
  await sandbox.teardown?.catch(() => undefined);
  try {
    await teardown(sandbox, deps);
  } catch (error) {
    log('sandbox removal failed', { id: sandbox.id, error: (error as Error).message });
    if (!sandboxes.has(sandbox.id)) {
      sandboxes.set(sandbox.id, sandbox);
      armExpiry(sandbox, RETRY_TEARDOWN_MS, deps);
    }
  }
  return true;
}

// Read fresh for each sandbox: the project of the current run may differ from the last one.
function runSettings(): typeof config {
  const settings = mergeOverrides(config, loadOverrides(join(dirname(config.codeRepo), 'project-sandbox.json')));
  if (!process.env.RUN_IMAGE) settings.runImage = settings.buildImage;
  return settings;
}

async function prepare(sandbox: LocalSandbox, deps: Deps): Promise<void> {
  const settings = runSettings();
  sandbox.fetch = 'running';
  const fetched = await fetchSource(sandbox, deps, settings);
  if ((await cancelled(sandbox, deps)) || !record(sandbox, 'fetch', fetched)) return;
  sandbox.build = 'running';
  const container = `${containerOf(sandbox)}-build`;
  // nocopy: Docker would otherwise copy the image's /work into an empty volume and hand its root back to root.
  const build = ['run', '--rm', ...sandboxArgs(container), ...cacheArgs(), '--volume', `${volumeOf(sandbox)}:${WORK_DIR}:nocopy`, settings.buildImage, 'sh', '-c', buildScript(settings)];
  const built = await deps.docker(build, { deadlineSeconds: config.buildDeadlineSeconds, container });
  if ((await cancelled(sandbox, deps)) || !record(sandbox, 'build', built)) return;
  await startApp(sandbox, deps, settings);
}

// Extracts the commit as root, then hands the files to the uid that builds and runs them.
async function fetchSource(sandbox: LocalSandbox, deps: Deps, settings: typeof config): Promise<Exit> {
  const created = await deps.docker(['volume', 'create', '--label', config.label, volumeOf(sandbox)]);
  if (sandbox.deleting || created.code !== 0) return created;
  const cached = await ensureCache(deps);
  if (sandbox.deleting || cached.code !== 0) return cached;
  const archive = deps.archive(sandbox.sha);
  const container = `${containerOf(sandbox)}-fetch`;
  const extract = `tar x -C ${WORK_DIR} && chown -R ${SANDBOX_UID}:${SANDBOX_UID} ${WORK_DIR} && chown ${SANDBOX_UID}:${SANDBOX_UID} ${CACHE_DIR}`;
  const args = ['run', '--rm', '--interactive', '--name', container, '--label', config.label, ...cacheArgs(), '--volume', `${volumeOf(sandbox)}:${WORK_DIR}`, config.fetchImage, 'sh', '-c', extract];
  const [archived, extracted] = await Promise.all([archive.exit, deps.docker(args, { deadlineSeconds: FETCH_DEADLINE_SECONDS, container, input: archive.stdout ?? undefined })]);
  if (archived.code !== 0) return archived;
  return extracted.code === 0 && sandbox.base && settings.mutationCommand ? extractBase(sandbox, deps) : extracted;
}

// The base commit goes beside the work tree, where the build finds the files that differ from it.
async function extractBase(sandbox: LocalSandbox, deps: Deps): Promise<Exit> {
  const archive = deps.archive(sandbox.base as string);
  const container = `${containerOf(sandbox)}-fetch-base`;
  const baseDir = `${WORK_DIR}/${BASE_DIR}`;
  const extract = `mkdir ${baseDir} && tar x -C ${baseDir} && chown -R ${SANDBOX_UID}:${SANDBOX_UID} ${baseDir}`;
  const args = ['run', '--rm', '--interactive', '--name', container, '--label', config.label, '--volume', `${volumeOf(sandbox)}:${WORK_DIR}`, config.fetchImage, 'sh', '-c', extract];
  const [archived, extracted] = await Promise.all([archive.exit, deps.docker(args, { deadlineSeconds: FETCH_DEADLINE_SECONDS, container, input: archive.stdout ?? undefined })]);
  return archived.code === 0 ? extracted : archived;
}

// One labelled npm cache volume per factory; Docker would create an unlabelled one on its own, so it is created here. Creating it again is harmless.
async function ensureCache(deps: Deps): Promise<Exit> {
  const created = await deps.docker(['volume', 'create', '--label', config.label, cacheVolume]);
  if (created.code === 0) return created;
  return { code: created.code, output: `cannot create build cache volume ${cacheVolume}: ${created.output}` };
}

function cacheArgs(): string[] {
  return ['--volume', `${cacheVolume}:${CACHE_DIR}`];
}

function record(sandbox: LocalSandbox, phase: 'fetch' | 'build', exit: Exit): boolean {
  if (sandbox.deleting) return false;
  sandbox[phase] = exit.code === 0 ? 'succeeded' : 'failed';
  if (exit.code !== 0) sandbox.failureLog = phase === 'build' && (exit as DeadlineExit).deadline ? deadlineLog(exit as DeadlineExit) : tail(exit.output);
  return exit.code === 0;
}

function deadlineLog({ output, startMs, stopMs, lines }: DeadlineExit): string {
  return deadlineReport({ seconds: config.buildDeadlineSeconds, startMs, stopMs, lines, tail: tail(output) });
}

// Published on loopback only: the judge reaches the app, other machines do not.
async function startApp(sandbox: LocalSandbox, deps: Deps, settings: typeof config): Promise<void> {
  sandbox.run = 'starting';
  const container = `${containerOf(sandbox)}-run`;
  const app = [
    'run', '--detach', ...sandboxArgs(container), '--env', `PORT=${APP_PORT}`, '--volume', `${volumeOf(sandbox)}:${WORK_DIR}:ro,nocopy`, '--tmpfs', '/tmp',
    '--publish', `${LOOPBACK}::${APP_PORT}`, ...(sandbox.render ? ['--publish', `${LOOPBACK}::${RENDER_PORT}`] : []), settings.runImage, 'sh', '-c', runScript(settings),
  ];
  const started = await deps.docker(app);
  if (await cancelled(sandbox, deps)) return;
  if (started.code !== 0) return void Object.assign(sandbox, { run: 'failed', failureLog: tail(started.output) });
  const published = await deps.docker(['port', container, String(APP_PORT)]);
  if (await cancelled(sandbox, deps)) return;
  sandbox.port = Number(published.output.trim().split('\n')[0].split(':').at(-1));
  if (sandbox.render && !(await startRenderer(sandbox, container, deps))) return;
  await watchApp(sandbox, container, deps);
}

// The renderer joins the app container's network, so it reaches the app at loopback and listens on the port the app container published.
async function startRenderer(sandbox: LocalSandbox, appContainer: string, deps: Deps): Promise<boolean> {
  const name = `${containerOf(sandbox)}-render`;
  const env = Object.entries(renderEnv(APP_PORT, RENDER_PORT)).flatMap(([key, value]) => ['--env', `${key}=${value}`]);
  const [, ...rest] = browserArgs(name, `container:${appContainer}`, env, config.browserImage);
  const started = await deps.docker(['run', '--detach', ...rest]);
  if (await cancelled(sandbox, deps)) return false;
  if (started.code !== 0) {
    failRenderer(sandbox, started.output);
    return true;
  }
  const published = await deps.docker(['port', appContainer, String(RENDER_PORT)]);
  if (await cancelled(sandbox, deps)) return false;
  sandbox.renderPort = Number(published.output.trim().split('\n')[0].split(':').at(-1));
  return true;
}

// A failed renderer costs the renderAddress and a log line; the app and the sandbox go on.
function failRenderer(sandbox: LocalSandbox, output: string): void {
  sandbox.renderFailed = true;
  log('renderer failed', { id: sandbox.id, log: tail(output) });
}

async function watchApp(sandbox: LocalSandbox, container: string, deps: Deps): Promise<void> {
  const graceMs = deps.rendererGraceMs ?? RENDERER_GRACE_MS;
  let appAnsweredAt: number | undefined;
  while (!sandbox.deleting) {
    const state = await deps.docker(['inspect', '--format', '{{.State.Running}} {{.State.ExitCode}}', container]);
    const [running, exitCode] = state.output.trim().split(' ');
    if (state.code !== 0 || running === 'false') {
      const succeeded = state.code === 0 && exitCode === '0';
      sandbox.run = succeeded ? 'none' : 'failed';
      if (!succeeded) sandbox.failureLog = tail((await deps.docker(['logs', container])).output);
      return;
    }
    if (sandbox.render && !sandbox.renderFailed && (await rendererExited(sandbox, deps))) await failRendererFromLog(sandbox, deps);
    if (sandbox.port && (await answers(sandbox.port))) {
      appAnsweredAt ??= Date.now();
      if (!sandbox.render || sandbox.renderFailed) return void (sandbox.run = 'ready');
      if (sandbox.renderPort && (await answers(sandbox.renderPort))) return void (sandbox.run = 'ready');
      if (Date.now() - appAnsweredAt >= graceMs) {
        await failRendererFromLog(sandbox, deps);
        return void (sandbox.run = 'ready');
      }
    }
    await sleep(READY_POLL_MS);
  }
}

async function rendererExited(sandbox: LocalSandbox, deps: Deps): Promise<boolean> {
  const state = await deps.docker(['inspect', '--format', '{{.State.Running}}', `${containerOf(sandbox)}-render`]);
  return state.code !== 0 || state.output.trim() === 'false';
}

async function failRendererFromLog(sandbox: LocalSandbox, deps: Deps): Promise<void> {
  failRenderer(sandbox, (await deps.docker(['logs', `${containerOf(sandbox)}-render`])).output);
}

// Docker's port proxy accepts connections before the app listens, so ready means the app answered a request.
function answers(port: number): Promise<boolean> {
  const { promise, resolve } = Promise.withResolvers<boolean>();
  const socket = connect(port, LOOPBACK, () => socket.write('GET / HTTP/1.0\r\n\r\n'));
  socket.setTimeout(PROBE_TIMEOUT_MS, () => socket.destroy());
  socket.once('data', () => {
    resolve(true);
    socket.destroy();
  });
  socket.once('close', () => resolve(false));
  socket.once('error', () => resolve(false));
  return promise;
}

async function destroy(id: string, deps: Deps = realDeps): Promise<void> {
  const sandbox = sandboxes.get(id);
  if (sandbox) await teardown(sandbox, deps);
}

// A call while a teardown runs joins it; the sandbox leaves the map only once every removal has succeeded.
function teardown(sandbox: LocalSandbox, deps: Deps): Promise<void> {
  sandbox.deleting = true;
  // A second app holds the sandbox's volume, so it goes first.
  const apps = [...sandboxes.values()].filter((app) => app.owner === sandbox);
  sandbox.teardown ??= Promise.all(apps.map((app) => teardown(app, deps)))
    .then(() => removeAll(sandbox, deps))
    .then(() => {
      if (sandboxes.get(sandbox.id) === sandbox) sandboxes.delete(sandbox.id);
      log('sandbox removed', { id: sandbox.id });
    })
    .finally(() => {
      sandbox.teardown = undefined;
    });
  return sandbox.teardown;
}

async function removeAll(sandbox: LocalSandbox, deps: Deps): Promise<void> {
  const name = containerOf(sandbox);
  const removals: [string[], RegExp][] = [
    ...['fetch', 'build', 'run', ...(sandbox.render ? ['render'] : [])].map((phase): [string[], RegExp] => [['rm', '--force', `${name}-${phase}`], /No such container/i]),
    ...(sandbox.owner ? [] : [[['volume', 'rm', '--force', volumeOf(sandbox)], /No such volume/i] satisfies [string[], RegExp]]),
  ];
  const errors: Error[] = [];
  for (const [args, gone] of removals) {
    const result = await deps.docker(args);
    if (result.code !== 0 && !gone.test(result.output)) errors.push(new Error(tail(result.output).trim() || `docker ${args.join(' ')} exited ${result.code}`));
  }
  if (errors.length) throw errors[0];
}

// Sandboxes live in this process's memory, so containers left by an earlier run are orphans.
async function removeLeftovers(deps: Deps = realDeps): Promise<void> {
  const filter = ['--filter', `label=${config.label}`];
  const containers = (await deps.docker(['ps', '--all', '--quiet', ...filter])).output.split(/\s+/).filter(Boolean);
  if (containers.length) await deps.docker(['rm', '--force', ...containers]);
  // The npm cache outlives sandboxes and launcher restarts.
  const volumes = (await deps.docker(['volume', 'ls', '--quiet', ...filter])).output.split(/\s+/).filter((name) => name && name !== cacheVolume);
  if (volumes.length) await deps.docker(['volume', 'rm', '--force', ...volumes]);
}

// Without `--init`, process 1 never reaps the orphans a build leaves; they fill the pids limit and the build hangs.
function sandboxArgs(container: string): string[] {
  const env = Object.entries(config.env).flatMap(([name, value]) => ['--env', `${name}=${value}`]);
  return ['--init', '--name', container, '--label', config.label, '--user', `${SANDBOX_UID}:${SANDBOX_UID}`, ...config.limits, '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges', '--pids-limit', String(PIDS_LIMIT), '--workdir', WORK_DIR, ...env];
}

function gitArchive(sha: string): Archive {
  const child = spawn('git', ['-C', config.codeRepo, 'archive', '--format=tar', sha], { stdio: ['ignore', 'pipe', 'pipe'] });
  return { stdout: child.stdout, exit: exitOf(child, [child.stderr]) };
}

// A shell as PID 1 ignores SIGTERM, so a phase past its deadline is removed rather than signalled.
// A call without its own deadline is killed after timeoutMs and rejects.
// A phase its own deadline timer removed comes back with deadline: true, when it started and stopped and its timed output lines.
function runDocker(args: string[], { deadlineSeconds, container, input, timeoutMs = DEFAULT_DOCKER_TIMEOUT_MS }: DockerOptions = {}, spawnFn: typeof spawn = spawn, now: () => number = Date.now): Promise<Exit> {
  const child = spawnFn('docker', args, { stdio: [input ? 'pipe' : 'ignore', 'pipe', 'pipe'] });
  if (input && child.stdin) input.pipe(child.stdin);
  const startMs = now();
  const lines: TimedLine[] = [];
  const exited = exitOf(child, [child.stdout, child.stderr], lines, now);
  if (deadlineSeconds && container) {
    let stopMs: number | undefined;
    const deadline = setTimeout(() => {
      stopMs = now();
      void runDocker(['rm', '--force', container], {}, spawnFn, now).catch(() => undefined);
    }, deadlineSeconds * MS_PER_SECOND);
    return exited.finally(() => clearTimeout(deadline)).then((exit): Exit => (stopMs === undefined ? exit : { ...exit, deadline: true, startMs, stopMs, lines } as DeadlineExit));
  }
  let limit: NodeJS.Timeout | undefined;
  const timedOut = new Promise<Exit>((_, reject) => {
    limit = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error(`docker ${args.slice(0, args[0] === 'volume' ? 2 : 1).join(' ')} timed out after ${timeoutMs} ms`));
    }, timeoutMs);
  });
  return Promise.race([exited, timedOut]).finally(() => clearTimeout(limit));
}

// With `lines`, also records each output line with its arrival time (the newest MAX_TIMED_LINES).
function exitOf(child: ChildProcess, outputs: (Readable | null)[], lines?: TimedLine[], now: () => number = Date.now): Promise<Exit> {
  const { promise, resolve } = Promise.withResolvers<Exit>();
  const retained = createTail(BUILD_LOG_TAIL_BYTES);
  let pending = '';
  let pendingAt = 0;
  for (const output of outputs) {
    output?.on('data', (chunk: Buffer) => {
      retained.push(chunk);
      if (!lines) return;
      pendingAt = now();
      const complete = (pending + chunk.toString('utf8')).split('\n');
      pending = complete.pop() ?? '';
      for (const line of complete) lines.push({ at: pendingAt, line });
      if (lines.length > MAX_TIMED_LINES) lines.splice(0, lines.length - MAX_TIMED_LINES);
    });
  }
  child.once('error', (error) => resolve({ code: -1, output: String(error) }));
  child.once('close', (code) => {
    if (lines && pending) lines.push({ at: pendingAt, line: pending });
    resolve({ code: code ?? -1, output: retained.toString() });
  });
  return promise;
}

function tail(text: string): string {
  return Buffer.from(text).subarray(-BUILD_LOG_TAIL_BYTES).toString('utf8');
}

function containerOf(sandbox: LocalSandbox): string {
  return `${factory}-${sandbox.id}`;
}

function volumeOf(sandbox: LocalSandbox): string {
  return `${containerOf(sandbox.owner ?? sandbox)}-work`;
}
