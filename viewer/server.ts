// Usage: node viewer/server.ts   serves the factories view. Runs in the cluster as the `viewer` service account of viewer/viewer.yaml.
//        FACTORY_REPO=. PORT=8091 node viewer/server.ts   serves the local factories of deploy/local.ts declared in a repository instead.
import { execFile, spawn } from 'node:child_process';
import { existsSync, readFileSync, readSync, openSync, closeSync, readdirSync, realpathSync, statSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { dirname, join } from 'node:path';
import http, { type ClientRequest, type IncomingMessage, type ServerResponse } from 'node:http';
import https from 'node:https';
import { createInterface } from 'node:readline';
import { setTimeout as sleep } from 'node:timers/promises';
import { promisify } from 'node:util';
import { CONTROL_HEADER, commandArgs, isLocalCaller, runnableProjects, setupArgs, STOPPING_COMMANDS, type CommandRequest } from './commands.ts';
import { applyLine, dropCallsFrom, roleOf, type FactoryActivity } from './state.ts';

const PORT = Number(process.env.PORT ?? '8080');
const SERVICE_ACCOUNT_DIR = '/var/run/secrets/kubernetes.io/serviceaccount';
// Must match AGENTS_LABEL in deploy/factory.ts and SANDBOX_LABEL in launcher/sandbox.ts.
const FACTORY_SELECTOR = 'factory.example/agents=true';
const SANDBOX_LABEL = 'factory.example/sandbox';
const LOG_CONTAINERS = new Set(['agent', 'launcher']);
const POLL_MS = 2_000;
const PUSH_MS = 500;
const HEARTBEAT_MS = 15_000;
// Calls open before the viewer started are found in the logs; no call outlives the orchestrator's 45-minute timeout.
const HISTORY_SECONDS = 3_600;
const PULSE_MAX_AGE_MS = 5_000;
const LOG_LINES_KEPT = 40;
const LOG_LINE_CHARS = 400;
const SANDBOX_PHASES = ['fetch', 'build', 'run'];
const HTTP_OK = 200;
const HTTP_ACCEPTED = 202;
const HTTP_BAD_REQUEST = 400;
const HTTP_FORBIDDEN = 403;
const HTTP_CONFLICT = 409;
const MAX_COMMAND_BODY_BYTES = 4_096;
const SETUP_TIMEOUT_MS = 30_000;
const LOCAL_SCRIPT = new URL('../deploy/local.ts', import.meta.url).pathname;
const HTTP_REDIRECT_START = 300;
const HTTP_NOT_FOUND = 404;
const HTTP_BAD_GATEWAY = 502;
const PAGE = readFileSync(new URL('index.html', import.meta.url));
const GEOMETRY = readFileSync(new URL('geometry.js', import.meta.url));
const LOCAL_REPO = process.env.FACTORY_REPO ?? '';
const NOT_RUNNING = 'not running';

type ContainerStatus = { name: string; ready: boolean; containerID?: string; state?: { running?: object } };
type Pod = { metadata: { name: string; labels?: Record<string, string> }; status?: { phase?: string; containerStatuses?: ContainerStatus[] } };
type List<T> = { items: T[] };
// `pid` and `url` are a local factory's.
type PodView = { name: string; role: string; ready: boolean; pid?: number; url?: string };
type SandboxView = { id: string; phases: Record<string, string> };
// The latest deploy/local.ts command started from the page, with its last output lines.
type CommandView = { name: string; project?: string; started: string; ended?: string; exit?: number; output: string[] };
// `projects` is set for local factories only: the page offers commands for those.
type Factory = FactoryActivity & { name: string; pods: PodView[]; sandboxes: SandboxView[]; error?: string; projects?: string[]; command?: CommandView };
type Tail = { factory: Factory; pod: string; container: string; containerId: string; lastStamp: string; request?: ClientRequest };
type PhaseLines = (phase: string) => Promise<string[]>;

const factories = new Map<string, Factory>();
const tails = new Map<string, Tail>();
const clients = new Set<ServerResponse>();
let sentState = '';
const logOffsets = new Map<string, number>();
const recentLines = new Map<string, string[]>();
const factoryFiles = new Map<string, string>();
const execFileAsync = promisify(execFile);
// Tests replace exec to fake Docker.
export const testing = { exec: execFileAsync as (file: string, args: string[], options?: object) => Promise<{ stdout: string | Buffer }>, factories, recentLines };

// Importing this file for its parser must not start the server.
if (import.meta.main) {
  const server = http.createServer(serve).listen(PORT, process.env.LISTEN_HOST, () => {
    const { port } = server.address() as AddressInfo;
    console.log(JSON.stringify({ time: new Date().toISOString(), component: 'viewer', event: 'started', port }));
  });
  setInterval(pushState, PUSH_MS);
  setInterval(() => send(': ping\n\n'), HEARTBEAT_MS);
  for (;;) {
    await poll().catch((error) => console.log(JSON.stringify({ time: new Date().toISOString(), component: 'viewer', event: 'poll failed', error: String(error) })));
    await sleep(POLL_MS);
  }
}

function factoryNamed(name: string): Factory {
  return { name, pods: [], sandboxes: [], calls: [], activity: {}, features: [] };
}

// Containers of a sandbox end in its phase; browser containers (<id>-inspect-<hex>) and work volumes are not sandboxes.
export function parseContainerName(name: string): { id: string; phase: 'fetch' | 'build' | 'run' } | undefined {
  const dash = name.lastIndexOf('-');
  const phase = name.slice(dash + 1);
  if (dash < 0 || (phase !== 'fetch' && phase !== 'build' && phase !== 'run')) return undefined;
  return { id: name.slice(0, dash), phase };
}

export function serve(request: IncomingMessage, response: ServerResponse): void {
  if (request.method === 'GET' && request.url === '/') {
    response.writeHead(HTTP_OK, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache' }).end(PAGE);
    return;
  }
  if (request.method === 'GET' && request.url === '/geometry.js') {
    response.writeHead(HTTP_OK, { 'Content-Type': 'text/javascript; charset=utf-8', 'Cache-Control': 'no-cache' }).end(GEOMETRY);
    return;
  }
  if (request.method === 'GET' && request.url === '/events') {
    response.writeHead(HTTP_OK, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
    if (sentState) response.write(sentState);
    clients.add(response);
    response.on('close', () => clients.delete(response));
    return;
  }
  const url = new URL(request.url ?? '/', 'http://viewer');
  if (request.method === 'GET' && url.pathname === '/logs') {
    serveLogs(url.searchParams.get('factory') ?? '', url.searchParams.get('node') ?? '', response);
    return;
  }
  if (LOCAL_REPO && request.method === 'POST' && (url.pathname === '/commands' || url.pathname === '/setup')) {
    serveCommand(request, response, url.pathname).catch((error) => reply(response, HTTP_BAD_GATEWAY, { error: String(error) }));
    return;
  }
  response.writeHead(HTTP_NOT_FOUND).end();
}

async function serveCommand(request: IncomingMessage, response: ServerResponse, path: string): Promise<void> {
  if (!isLocalCaller(request.socket.remoteAddress, request.headers.host, request.headers[CONTROL_HEADER])) {
    return reply(response, HTTP_FORBIDDEN, { error: 'commands are taken from this machine only' });
  }
  const body = await commandRequest(request);
  if (!body) return reply(response, HTTP_BAD_REQUEST, { error: 'the body must be a JSON object' });
  if (path === '/setup') {
    const args = setupArgs(body);
    if ('error' in args) return reply(response, HTTP_BAD_REQUEST, args);
    return reply(response, HTTP_OK, await runToEnd(args));
  }
  const args = commandArgs(body, factoryFiles, runnableProjects(LOCAL_REPO));
  if ('error' in args) return reply(response, HTTP_BAD_REQUEST, args);
  const factory = factories.get(String(body.factory));
  if (!factory) return reply(response, HTTP_BAD_REQUEST, { error: `no factory ${String(body.factory)}` });
  const running = factory.command && !factory.command.ended ? factory.command.name : undefined;
  if (running && !STOPPING_COMMANDS.has(args[0])) return reply(response, HTTP_CONFLICT, { error: `${running} is still running` });
  startCommand(factory, args);
  reply(response, HTTP_ACCEPTED, { ok: true });
}

async function commandRequest(request: IncomingMessage): Promise<CommandRequest | undefined> {
  let text = '';
  for await (const chunk of request) {
    text += chunk;
    if (text.length > MAX_COMMAND_BODY_BYTES) return undefined;
  }
  try {
    const value: unknown = JSON.parse(text);
    return typeof value === 'object' && value !== null && !Array.isArray(value) ? value : undefined;
  } catch {
    return undefined;
  }
}

async function runToEnd(args: string[]): Promise<{ code: number; output: string }> {
  try {
    const { stdout, stderr } = await execFileAsync(process.execPath, [LOCAL_SCRIPT, ...args], { cwd: LOCAL_REPO, timeout: SETUP_TIMEOUT_MS });
    return { code: 0, output: `${stdout}${stderr}`.trim() };
  } catch (error) {
    const failed = error as { code?: unknown; stdout?: string; stderr?: string };
    return { code: typeof failed.code === 'number' ? failed.code : 1, output: `${failed.stdout ?? ''}${failed.stderr || String(error)}`.trim() };
  }
}

// shortcut: the command dies with the viewer once it writes again; detach it if long runs must outlive the page.
function startCommand(factory: Factory, args: string[]): void {
  const command: CommandView = { name: args[0], project: args[2], started: new Date().toISOString(), output: [] };
  factory.command = command;
  const child = spawn(process.execPath, [LOCAL_SCRIPT, ...args], { cwd: LOCAL_REPO, stdio: ['ignore', 'pipe', 'pipe'] });
  const keep = (line: string) => {
    command.output.push(line.slice(0, LOG_LINE_CHARS));
    if (command.output.length > LOG_LINES_KEPT) command.output.shift();
  };
  createInterface({ input: child.stdout }).on('line', keep);
  createInterface({ input: child.stderr }).on('line', keep);
  child.on('error', (error) => keep(String(error)));
  child.on('close', (code) => Object.assign(command, { ended: new Date().toISOString(), exit: code ?? 1 }));
}

function reply(response: ServerResponse, status: number, body: object): void {
  response.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-cache' }).end(JSON.stringify(body));
}

async function serveLogs(factoryName: string, node: string, response: ServerResponse): Promise<void> {
  try {
    const lines = await linesOf(factoryName, node);
    response.writeHead(HTTP_OK, { 'Content-Type': 'application/json', 'Cache-Control': 'no-cache' }).end(JSON.stringify(lines));
  } catch (error) {
    response.writeHead(HTTP_BAD_GATEWAY, { 'Content-Type': 'text/plain; charset=utf-8' }).end(String(error));
  }
}

// Agent lines are kept as they stream in; a sandbox's are read when asked for, since nothing else needs them.
async function linesOf(factoryName: string, node: string): Promise<string[]> {
  const sandbox = factories.get(factoryName)?.sandboxes.find((candidate) => candidate.id === node);
  if (!sandbox) return recentLines.get(`${factoryName}/${node}`) ?? [];
  const read = LOCAL_REPO ? containerLines(factoryName, sandbox.id) : await podLines(factoryName, sandbox.id);
  const phases = SANDBOX_PHASES.filter((phase) => sandbox.phases[phase]);
  // The page shows `== phase: state ==` lines as headings.
  const sections = await Promise.all(phases.map(async (phase) => [`== ${phase}: ${sandbox.phases[phase]} ==`, ...(await read(phase).catch((error: Error) => [error.message]))]));
  return sections.flat().map((line) => line.slice(0, LOG_LINE_CHARS));
}

async function podLines(factoryName: string, id: string): Promise<PhaseLines> {
  const namespace = `${factoryName}-sandboxes`;
  const pods = (await kube<List<Pod>>(`/api/v1/namespaces/${namespace}/pods?labelSelector=${encodeURIComponent(`${SANDBOX_LABEL}=${id}`)}`)).items;
  return async (phase) => {
    const pod = pods.find((candidate) => candidate.metadata.labels?.phase === phase);
    if (!pod) return [];
    return linesIn(await kubeText(`/api/v1/namespaces/${namespace}/pods/${pod.metadata.name}/log?tailLines=${LOG_LINES_KEPT}`));
  };
}

// docker logs splits the container's stdout and stderr; their timestamps put the lines back in order.
function containerLines(factoryName: string, id: string): PhaseLines {
  return async (phase) => {
    const args = ['logs', '--timestamps', '--tail', String(LOG_LINES_KEPT), `${factoryName}-${id}-${phase}`];
    const { stdout, stderr } = await execFileAsync('docker', args);
    return [...linesIn(stdout), ...linesIn(stderr)].sort().map((line) => line.slice(line.indexOf(' ') + 1));
  };
}

function linesIn(text: string): string[] {
  return text.split('\n').filter(Boolean);
}

function remember(factory: Factory, pod: string, line: string): void {
  const key = `${factory.name}/${pod}`;
  const lines = recentLines.get(key) ?? [];
  lines.push(line.slice(0, LOG_LINE_CHARS));
  if (lines.length > LOG_LINES_KEPT) lines.shift();
  recentLines.set(key, lines);
}

function pushState(): void {
  const state = `event: state\ndata: ${JSON.stringify([...factories.values()])}\n\n`;
  if (state === sentState) return;
  sentState = state;
  send(state);
}

function send(message: string): void {
  for (const client of clients) client.write(message);
}

async function poll(): Promise<void> {
  if (LOCAL_REPO) return observeRepo(LOCAL_REPO);
  const namespaces = await kube<List<{ metadata: { name: string } }>>(`/api/v1/namespaces?labelSelector=${encodeURIComponent(FACTORY_SELECTOR)}`);
  const names = new Set(namespaces.items.map((namespace) => namespace.metadata.name));
  for (const name of factories.keys()) {
    if (!names.has(name)) factories.delete(name);
  }
  await Promise.all([...names].map(observe));
}

async function observe(name: string): Promise<void> {
  const factory = factories.get(name) ?? factoryNamed(name);
  factories.set(name, factory);
  try {
    const [pods, sandboxPods] = await Promise.all([podsIn(name), podsIn(`${name}-sandboxes`)]);
    factory.pods = pods.map((pod) => ({ name: pod.metadata.name, role: roleOf(pod.metadata.name), ready: isReady(pod) }));
    factory.sandboxes = sandboxesOf(sandboxPods);
    factory.error = undefined;
    for (const pod of pods) follow(factory, pod);
    forgetGone(factory, new Set(pods.map((pod) => pod.metadata.name)));
  } catch (error) {
    factory.error = String(error);
  }
}

async function observeRepo(repo: string): Promise<void> {
  const declared = await declaredFactories(repo);
  for (const name of factories.keys()) {
    if (!declared.has(name)) factories.delete(name);
  }
  factoryFiles.clear();
  const projects = runnableProjects(repo);
  for (const [name, { home, file }] of declared) {
    factoryFiles.set(name, file);
    await observeLocal(name, home, projects);
  }
}

// A repository declares its factories in factory.yaml and factories/*.yaml; deploy/local.ts keeps each one's data in
// .factory/<name> beside the file's target. Two files naming one factory share its containers: the running one is shown.
async function declaredFactories(repo: string): Promise<Map<string, { home: string; file: string }>> {
  // The cluster runs this file from a ConfigMap without node_modules: a static import of yaml would break it there.
  const { parse } = await import('yaml');
  const dir = join(repo, 'factories');
  const listed = existsSync(dir) ? readdirSync(dir).filter((file) => file.endsWith('.yaml')).map((file) => join(dir, file)) : [];
  const declared = new Map<string, { home: string; file: string }>();
  for (const file of [join(repo, 'factory.yaml'), ...listed].filter((file) => existsSync(file))) {
    const { name } = parse(readFileSync(file, 'utf8')) as { name: string };
    const home = join(dirname(realpathSync(file)), '.factory', name);
    if (!declared.has(name) || existsSync(join(home, 'state.json'))) declared.set(name, { home, file });
  }
  return declared;
}

// A local factory's pods are its processes, their logs its log files, its sandboxes the Docker containers of launcher/docker.ts.
export async function observeLocal(name: string, home: string, projects: string[]): Promise<void> {
  const factory = factories.get(name) ?? factoryNamed(name);
  factories.set(name, factory);
  factory.projects = projects;
  const statePath = join(home, 'state.json');
  if (!existsSync(statePath)) {
    Object.assign(factory, { pods: [], calls: [], error: NOT_RUNNING });
    factory.sandboxes = [];
    return;
  }
  try {
    const { pids, ports } = JSON.parse(readFileSync(statePath, 'utf8')) as { pids: Record<string, number>; ports: Record<string, number> };
    factory.pods = Object.entries(pids).map(([pod, pid]) => ({ name: pod, role: roleOf(pod), ready: isAlive(pid), pid, url: `http://localhost:${ports[pod]}` }));
    for (const pod of Object.keys(pids)) readNewLines(factory, pod, join(home, 'logs', `${pod}.log`));
    factory.error = undefined;
    try {
      factory.sandboxes = await localSandboxes(name);
    } catch {
      // docker ps failed: keep the previous sandboxes.
    }
  } catch (error) {
    factory.error = String(error);
  }
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

// Containers are named <factory>-<sandbox id>-<phase>; build and fetch containers are removed when they end.
async function localSandboxes(name: string): Promise<SandboxView[]> {
  const { stdout } = await testing.exec('docker', ['ps', '--all', '--filter', `label=factory.local=${name}`, '--format', '{{.Names}} {{.State}}'], { encoding: 'utf8' });
  const listed = String(stdout);
  const sandboxes = new Map<string, SandboxView>();
  for (const [container, state] of listed.split('\n').filter(Boolean).map((line) => line.split(' '))) {
    const parsed = parseContainerName(container.slice(name.length + 1));
    if (!parsed) continue;
    const { id, phase } = parsed;
    const sandbox = sandboxes.get(id) ?? { id, phases: {} };
    sandbox.phases[phase] = state;
    sandboxes.set(id, sandbox);
  }
  return [...sandboxes.values()];
}

// shortcut: reads each log from its start on the first poll, so a large log delays the first view; seek to the last hour if that bites.
function readNewLines(factory: Factory, pod: string, file: string): void {
  if (!existsSync(file)) return;
  const size = statSync(file).size;
  const offset = Math.min(logOffsets.get(file) ?? 0, size);
  if (size === offset) return;
  const buffer = Buffer.alloc(size - offset);
  const descriptor = openSync(file, 'r');
  readSync(descriptor, buffer, 0, buffer.length, offset);
  closeSync(descriptor);
  const text = buffer.toString('utf8');
  const complete = text.lastIndexOf('\n') + 1;
  logOffsets.set(file, offset + Buffer.byteLength(text.slice(0, complete)));
  for (const line of text.slice(0, complete).split('\n').filter(Boolean)) {
    remember(factory, pod, line);
    const pulse = applyLine(factory, pod, line);
    const time = Date.parse((/"time":"([^"]+)"/.exec(line) ?? [])[1] ?? '');
    if (pulse && Date.now() - time < PULSE_MAX_AGE_MS) send(`event: pulse\ndata: ${JSON.stringify({ factory: factory.name, ...pulse })}\n\n`);
  }
}

async function podsIn(namespace: string): Promise<Pod[]> {
  return (await kube<List<Pod>>(`/api/v1/namespaces/${namespace}/pods`)).items;
}

function isReady(pod: Pod): boolean {
  const containers = pod.status?.containerStatuses ?? [];
  return containers.length > 0 && containers.every((container) => container.ready);
}

function sandboxesOf(pods: Pod[]): SandboxView[] {
  const sandboxes = new Map<string, SandboxView>();
  for (const pod of pods) {
    const { [SANDBOX_LABEL]: id, phase } = pod.metadata.labels ?? {};
    if (!id || !phase) continue;
    const sandbox = sandboxes.get(id) ?? { id, phases: {} };
    sandbox.phases[phase] = (pod.status?.phase ?? 'unknown').toLowerCase();
    sandboxes.set(id, sandbox);
  }
  return [...sandboxes.values()];
}

// One log stream per container: a new container starts a new log, and the calls the old one had open are over.
function follow(factory: Factory, pod: Pod): void {
  const container = pod.status?.containerStatuses?.find((status) => LOG_CONTAINERS.has(status.name));
  if (!container?.containerID || !container.state?.running) return;
  const key = `${factory.name}/${pod.metadata.name}`;
  const known = tails.get(key);
  if (known?.factory === factory && known.containerId === container.containerID) {
    if (!known.request) open(known);
    return;
  }
  known?.request?.destroy();
  dropCallsFrom(factory, pod.metadata.name);
  const tail = { factory, pod: pod.metadata.name, container: container.name, containerId: container.containerID, lastStamp: '' };
  tails.set(key, tail);
  open(tail);
}

function forgetGone(factory: Factory, present: Set<string>): void {
  for (const [key, tail] of tails) {
    if (tail.factory !== factory || present.has(tail.pod)) continue;
    tail.request?.destroy();
    tails.delete(key);
    recentLines.delete(key);
    dropCallsFrom(factory, tail.pod);
    delete factory.activity[tail.pod];
  }
}

function open(tail: Tail): void {
  const since = tail.lastStamp ? `sinceTime=${encodeURIComponent(tail.lastStamp)}` : `sinceSeconds=${HISTORY_SECONDS}`;
  const path = `/api/v1/namespaces/${tail.factory.name}/pods/${tail.pod}/log?container=${tail.container}&follow=true&timestamps=true&${since}`;
  const request = kubeRequest(path, (response) => {
    response.on('close', () => close(tail, request));
    if (response.statusCode !== HTTP_OK) return response.resume();
    createInterface({ input: response }).on('line', (line) => onLogLine(tail, line));
  });
  request.on('error', () => close(tail, request));
  tail.request = request;
}

// The next poll reopens a stream that ended, from the last line it gave.
function close(tail: Tail, request: ClientRequest): void {
  if (tail.request === request) tail.request = undefined;
}

// Lines arrive as `<RFC 3339 timestamp, fixed width> <line>`; a reopened stream repeats the line it stopped at.
function onLogLine(tail: Tail, line: string): void {
  const space = line.indexOf(' ');
  const stamp = line.slice(0, space);
  if (space < 0 || stamp <= tail.lastStamp) return;
  tail.lastStamp = stamp;
  remember(tail.factory, tail.pod, line.slice(space + 1));
  const pulse = applyLine(tail.factory, tail.pod, line.slice(space + 1));
  const fresh = Date.now() - Date.parse(stamp) < PULSE_MAX_AGE_MS;
  if (pulse && fresh) send(`event: pulse\ndata: ${JSON.stringify({ factory: tail.factory.name, ...pulse })}\n\n`);
}

function kubeRequest(path: string, onResponse: (response: IncomingMessage) => void): ClientRequest {
  const options = {
    host: process.env.KUBERNETES_SERVICE_HOST,
    port: process.env.KUBERNETES_SERVICE_PORT,
    path,
    ca: readFileSync(`${SERVICE_ACCOUNT_DIR}/ca.crt`),
    headers: { Authorization: `Bearer ${readFileSync(`${SERVICE_ACCOUNT_DIR}/token`, 'utf8')}` },
  };
  return https.get(options, onResponse);
}

async function kube<T>(path: string): Promise<T> {
  return JSON.parse((await kubeText(path)) || '{}');
}

function kubeText(path: string): Promise<string> {
  const { promise, resolve, reject } = Promise.withResolvers<string>();
  const request = kubeRequest(path, (response) => {
    const chunks: Buffer[] = [];
    response.on('data', (chunk: Buffer) => chunks.push(chunk));
    response.on('error', reject);
    response.on('end', () => {
      const text = Buffer.concat(chunks).toString();
      if ((response.statusCode ?? HTTP_OK) < HTTP_REDIRECT_START) return resolve(text);
      reject(new Error(JSON.parse(text || '{}').message ?? `kubernetes answered ${response.statusCode}`));
    });
  });
  request.on('error', reject);
  return promise;
}
