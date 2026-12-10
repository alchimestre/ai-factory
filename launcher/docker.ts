// The local binding's launcher: launcher.ts's control API, with Docker containers and volumes in place of pods and claims.
import { type ChildProcess, spawn } from 'node:child_process';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { connect } from 'node:net';
import type { Readable } from 'node:stream';
import { setTimeout as sleep } from 'node:timers/promises';
import {
  callerName, createServer, HTTP_BAD_REQUEST, HTTP_FORBIDDEN, HTTP_NOT_FOUND, HTTP_OK, listen, logger, readBody, reply, required,
} from '../agent/service.ts';
import {
  APP_PORT, BUILD_DEADLINE_SECONDS, BUILD_LOG_TAIL_BYTES, buildScript, dockerLimits, FETCH_DEADLINE_SECONDS, runScript, SANDBOX_UID, type Sandbox, sandboxId, sandboxStatus,
} from './sandbox.ts';

const CONTROL_PORT = 8443;
const DEFAULT_TTL_SECONDS = 7_200;
const MS_PER_SECOND = 1_000;
const READY_POLL_MS = 1_000;
const PROBE_TIMEOUT_MS = 2_000;
const HTTP_CREATED = 201;
const HTTP_ACCEPTED = 202;
const HTTP_METHOD_NOT_ALLOWED = 405;
const SHA_PATTERN = /^[0-9a-f]{40}$/;
const WORK_DIR = '/work';
const LOOPBACK = '127.0.0.1';

type LocalSandbox = Sandbox & { failureLog?: string; port?: number };
type Exit = { code: number; output: string };
type DockerOptions = { deadlineSeconds?: number; container?: string; input?: Readable };

const factory = required('FACTORY_NAME');
const config = {
  orchestrator: required('ORCHESTRATOR'),
  observers: new Set(required('OBSERVERS').split(',')),
  label: `factory.local=${factory}`,
  codeRepo: required('CODE_REPO_DIR'),
  ttlSeconds: Number(process.env.TTL_SECONDS ?? DEFAULT_TTL_SECONDS),
  fetchImage: required('FETCH_IMAGE'),
  buildImage: required('BUILD_IMAGE'),
  runImage: process.env.RUN_IMAGE || required('BUILD_IMAGE'),
  buildCommand: required('BUILD_COMMAND'),
  runCommand: required('RUN_COMMAND'),
  env: JSON.parse(process.env.SANDBOX_ENV ?? '{}') as Record<string, string>,
  buildDeadlineSeconds: Number(process.env.BUILD_DEADLINE_SECONDS ?? BUILD_DEADLINE_SECONDS),
  limits: dockerLimits(JSON.parse(process.env.SANDBOX_RESOURCES ?? '{}') as object),
};
const sandboxes = new Map<string, LocalSandbox>();
const log = logger('launcher');

await removeLeftovers();
const server = createServer((request, response) => void handle(request, response));
listen(server, CONTROL_PORT, () => log('started', { orchestrator: config.orchestrator }));
process.on('SIGTERM', () => void Promise.all([...sandboxes.keys()].map(destroy)).then(() => process.exit(0)));

async function handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
  const caller = callerName(request);
  if (caller !== config.orchestrator) return reply(response, HTTP_FORBIDDEN, { error: `caller ${caller} is not the orchestrator` });
  const [, collection, id] = new URL(request.url ?? '/', 'http://launcher').pathname.split('/');
  if (collection !== 'sandboxes') return reply(response, HTTP_NOT_FOUND, { error: 'unknown path' });
  if (request.method === 'POST' && !id) {
    const { sha, observer } = JSON.parse(await readBody(request)) as { sha?: string; observer?: string };
    const [status, body] = start(sha, observer);
    return reply(response, status, body);
  }
  const sandbox = id ? sandboxes.get(id) : undefined;
  if (id && !sandbox) return reply(response, HTTP_NOT_FOUND, { error: `no sandbox ${id}` });
  if (request.method === 'GET' && sandbox) return reply(response, HTTP_OK, describe(sandbox));
  if (request.method === 'DELETE' && sandbox) {
    void destroy(sandbox.id);
    return reply(response, HTTP_ACCEPTED, { id, status: 'destroying' });
  }
  reply(response, HTTP_METHOD_NOT_ALLOWED, { error: 'method not allowed' });
}

function start(sha: string | undefined, observer: string | undefined): [number, object] {
  if (!sha || !SHA_PATTERN.test(sha)) return [HTTP_BAD_REQUEST, { error: 'sha must be a full 40-character commit id' }];
  if (!observer || !config.observers.has(observer)) return [HTTP_BAD_REQUEST, { error: `observer ${observer} is not allowed` }];
  const id = sandboxId(sha, observer);
  const existing = sandboxes.get(id);
  if (existing) return [HTTP_CREATED, describe(existing)];
  const ttlMs = config.ttlSeconds * MS_PER_SECOND;
  const sandbox: LocalSandbox = { id, sha, observer, expiresAt: Date.now() + ttlMs };
  sandboxes.set(id, sandbox);
  setTimeout(() => sandboxes.get(id) === sandbox && void destroy(id), ttlMs).unref();
  log('sandbox requested', { id, sha, observer });
  void prepare(sandbox).catch((error: Error) => {
    log('sandbox step failed', { id, error: error.message });
    Object.assign(sandbox, { run: 'failed', failureLog: error.message });
  });
  return [HTTP_CREATED, describe(sandbox)];
}

function describe(sandbox: LocalSandbox) {
  const { id, sha, observer, fetch, build, run, failureLog, port, expiresAt } = sandbox;
  return { id, sha, observer, status: sandboxStatus(sandbox), phases: { fetch, build, run }, failureLog, address: port ? `${LOOPBACK}:${port}` : '', expiresAt };
}

async function prepare(sandbox: LocalSandbox): Promise<void> {
  sandbox.fetch = 'running';
  if (!record(sandbox, 'fetch', await fetchSource(sandbox))) return;
  sandbox.build = 'running';
  const container = `${containerOf(sandbox)}-build`;
  // nocopy: Docker would otherwise copy the image's /work into an empty volume and hand its root back to root.
  const build = ['run', '--rm', ...sandboxArgs(container), '--volume', `${volumeOf(sandbox)}:${WORK_DIR}:nocopy`, config.buildImage, 'sh', '-c', buildScript(config)];
  if (!record(sandbox, 'build', await docker(build, { deadlineSeconds: config.buildDeadlineSeconds, container }))) return;
  await startApp(sandbox);
}

// Extracts the commit as root, then hands the files to the uid that builds and runs them.
async function fetchSource(sandbox: LocalSandbox): Promise<Exit> {
  await docker(['volume', 'create', '--label', config.label, volumeOf(sandbox)]);
  const archive = spawn('git', ['-C', config.codeRepo, 'archive', '--format=tar', sandbox.sha], { stdio: ['ignore', 'pipe', 'pipe'] });
  const container = `${containerOf(sandbox)}-fetch`;
  const extract = `tar x -C ${WORK_DIR} && chown -R ${SANDBOX_UID}:${SANDBOX_UID} ${WORK_DIR}`;
  const args = ['run', '--rm', '--interactive', '--name', container, '--label', config.label, '--volume', `${volumeOf(sandbox)}:${WORK_DIR}`, config.fetchImage, 'sh', '-c', extract];
  const [archived, extracted] = await Promise.all([exitOf(archive, [archive.stderr]), docker(args, { deadlineSeconds: FETCH_DEADLINE_SECONDS, container, input: archive.stdout })]);
  return archived.code === 0 ? extracted : archived;
}

function record(sandbox: LocalSandbox, phase: 'fetch' | 'build', exit: Exit): boolean {
  if (sandbox.deleting) return false;
  sandbox[phase] = exit.code === 0 ? 'succeeded' : 'failed';
  if (exit.code !== 0) sandbox.failureLog = tail(exit.output);
  return exit.code === 0;
}

// Published on loopback only: the judge reaches the app, other machines do not.
async function startApp(sandbox: LocalSandbox): Promise<void> {
  sandbox.run = 'starting';
  const container = `${containerOf(sandbox)}-run`;
  const app = [
    'run', '--detach', ...sandboxArgs(container), '--env', `PORT=${APP_PORT}`, '--volume', `${volumeOf(sandbox)}:${WORK_DIR}:ro,nocopy`, '--tmpfs', '/tmp',
    '--publish', `${LOOPBACK}::${APP_PORT}`, config.runImage, 'sh', '-c', runScript(config),
  ];
  const started = await docker(app);
  if (started.code !== 0) return void Object.assign(sandbox, { run: 'failed', failureLog: tail(started.output) });
  const published = await docker(['port', container, String(APP_PORT)]);
  sandbox.port = Number(published.output.trim().split('\n')[0].split(':').at(-1));
  await watchApp(sandbox, container);
}

async function watchApp(sandbox: LocalSandbox, container: string): Promise<void> {
  while (!sandbox.deleting) {
    const state = await docker(['inspect', '--format', '{{.State.Running}} {{.State.ExitCode}}', container]);
    const [running, exitCode] = state.output.trim().split(' ');
    if (state.code !== 0 || running === 'false') {
      const succeeded = state.code === 0 && exitCode === '0';
      sandbox.run = succeeded ? 'none' : 'failed';
      if (!succeeded) sandbox.failureLog = tail((await docker(['logs', container])).output);
      return;
    }
    if (sandbox.port && (await answers(sandbox.port))) {
      sandbox.run = 'ready';
      return;
    }
    await sleep(READY_POLL_MS);
  }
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

async function destroy(id: string): Promise<void> {
  const sandbox = sandboxes.get(id);
  if (!sandbox || sandbox.deleting) return;
  sandbox.deleting = true;
  const name = containerOf(sandbox);
  await docker(['rm', '--force', `${name}-fetch`, `${name}-build`, `${name}-run`]);
  await docker(['volume', 'rm', '--force', volumeOf(sandbox)]);
  sandboxes.delete(id);
  log('sandbox removed', { id });
}

// Sandboxes live in this process's memory, so containers left by an earlier run are orphans.
async function removeLeftovers(): Promise<void> {
  const filter = ['--filter', `label=${config.label}`];
  const containers = (await docker(['ps', '--all', '--quiet', ...filter])).output.split(/\s+/).filter(Boolean);
  if (containers.length) await docker(['rm', '--force', ...containers]);
  const volumes = (await docker(['volume', 'ls', '--quiet', ...filter])).output.split(/\s+/).filter(Boolean);
  if (volumes.length) await docker(['volume', 'rm', '--force', ...volumes]);
}

function sandboxArgs(container: string): string[] {
  const env = Object.entries(config.env).flatMap(([name, value]) => ['--env', `${name}=${value}`]);
  return ['--name', container, '--label', config.label, '--user', `${SANDBOX_UID}:${SANDBOX_UID}`, ...config.limits, '--workdir', WORK_DIR, ...env];
}

// A shell as PID 1 ignores SIGTERM, so a phase past its deadline is removed rather than signalled.
function docker(args: string[], { deadlineSeconds, container, input }: DockerOptions = {}): Promise<Exit> {
  const child = spawn('docker', args, { stdio: [input ? 'pipe' : 'ignore', 'pipe', 'pipe'] });
  if (input && child.stdin) input.pipe(child.stdin);
  const deadline = deadlineSeconds && container
    ? setTimeout(() => void docker(['rm', '--force', container]), deadlineSeconds * MS_PER_SECOND)
    : undefined;
  return exitOf(child, [child.stdout, child.stderr]).finally(() => clearTimeout(deadline));
}

function exitOf(child: ChildProcess, outputs: (Readable | null)[]): Promise<Exit> {
  const { promise, resolve } = Promise.withResolvers<Exit>();
  const chunks: Buffer[] = [];
  for (const output of outputs) output?.on('data', (chunk: Buffer) => chunks.push(chunk));
  child.once('error', (error) => resolve({ code: -1, output: String(error) }));
  child.once('close', (code) => resolve({ code: code ?? -1, output: Buffer.concat(chunks).toString('utf8') }));
  return promise;
}

function tail(text: string): string {
  return Buffer.from(text).subarray(-BUILD_LOG_TAIL_BYTES).toString('utf8');
}

function containerOf(sandbox: LocalSandbox): string {
  return `${factory}-${sandbox.id}`;
}

function volumeOf(sandbox: LocalSandbox): string {
  return `${containerOf(sandbox)}-work`;
}
