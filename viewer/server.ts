// Usage: node viewer/server.ts   serves the factories view. Runs in the cluster as the `viewer` service account of viewer/viewer.yaml.
//        FACTORY_REPO=. PORT=8091 node viewer/server.ts   serves the local factories of deploy/local.ts declared in a repository instead.
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, readSync, openSync, closeSync, readdirSync, realpathSync, statSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { dirname, join } from 'node:path';
import http, { type ClientRequest, type IncomingMessage, type ServerResponse } from 'node:http';
import https from 'node:https';
import { createInterface } from 'node:readline';
import { setTimeout as sleep } from 'node:timers/promises';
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
const HTTP_OK = 200;
const HTTP_REDIRECT_START = 300;
const HTTP_NOT_FOUND = 404;
const PAGE = readFileSync(new URL('index.html', import.meta.url));
const LOCAL_REPO = process.env.FACTORY_REPO ?? '';
const NOT_RUNNING = 'not running';

type ContainerStatus = { name: string; ready: boolean; containerID?: string; state?: { running?: object } };
type Pod = { metadata: { name: string; labels?: Record<string, string> }; status?: { phase?: string; containerStatuses?: ContainerStatus[] } };
type List<T> = { items: T[] };
type PodView = { name: string; role: string; ready: boolean };
type SandboxView = { id: string; phases: Record<string, string> };
type Factory = FactoryActivity & { name: string; pods: PodView[]; sandboxes: SandboxView[]; error?: string };
type Tail = { factory: Factory; pod: string; container: string; containerId: string; lastStamp: string; request?: ClientRequest };

const factories = new Map<string, Factory>();
const tails = new Map<string, Tail>();
const clients = new Set<ServerResponse>();
let sentState = '';
const logOffsets = new Map<string, number>();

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

function serve(request: IncomingMessage, response: ServerResponse): void {
  if (request.method === 'GET' && request.url === '/') {
    response.writeHead(HTTP_OK, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache' }).end(PAGE);
    return;
  }
  if (request.method === 'GET' && request.url === '/events') {
    response.writeHead(HTTP_OK, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
    if (sentState) response.write(sentState);
    clients.add(response);
    response.on('close', () => clients.delete(response));
    return;
  }
  response.writeHead(HTTP_NOT_FOUND).end();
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
  const factory = factories.get(name) ?? { name, pods: [], sandboxes: [], calls: [], activity: {} };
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
  const homes = await declaredHomes(repo);
  for (const name of factories.keys()) {
    if (!homes.has(name)) factories.delete(name);
  }
  for (const [name, home] of homes) observeLocal(name, home);
}

// A repository declares its factories in factory.yaml and factories/*.yaml; deploy/local.ts keeps each one's data in
// .factory/<name> beside the file's target. Two files naming one factory share its containers: the running one is shown.
async function declaredHomes(repo: string): Promise<Map<string, string>> {
  // The cluster runs this file from a ConfigMap without node_modules: a static import of yaml would break it there.
  const { parse } = await import('yaml');
  const dir = join(repo, 'factories');
  const listed = existsSync(dir) ? readdirSync(dir).filter((file) => file.endsWith('.yaml')).map((file) => join(dir, file)) : [];
  const homes = new Map<string, string>();
  for (const file of [join(repo, 'factory.yaml'), ...listed].filter((file) => existsSync(file))) {
    const { name } = parse(readFileSync(file, 'utf8')) as { name: string };
    const home = join(dirname(realpathSync(file)), '.factory', name);
    if (!homes.has(name) || existsSync(join(home, 'state.json'))) homes.set(name, home);
  }
  return homes;
}

// A local factory's pods are its processes, their logs its log files, its sandboxes the Docker containers of launcher/docker.ts.
function observeLocal(name: string, home: string): void {
  const factory = factories.get(name) ?? { name, pods: [], sandboxes: [], calls: [], activity: {} };
  factories.set(name, factory);
  const statePath = join(home, 'state.json');
  if (!existsSync(statePath)) {
    Object.assign(factory, { pods: [], sandboxes: [], calls: [], error: NOT_RUNNING });
    return;
  }
  try {
    const { pids } = JSON.parse(readFileSync(statePath, 'utf8')) as { pids: Record<string, number> };
    factory.pods = Object.entries(pids).map(([pod, pid]) => ({ name: pod, role: roleOf(pod), ready: isAlive(pid) }));
    factory.sandboxes = localSandboxes(name);
    factory.error = undefined;
    for (const pod of Object.keys(pids)) readNewLines(factory, pod, join(home, 'logs', `${pod}.log`));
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
function localSandboxes(name: string): SandboxView[] {
  const listed = execFileSync('docker', ['ps', '--all', '--filter', `label=factory.local=${name}`, '--format', '{{.Names}} {{.State}}'], { encoding: 'utf8' });
  const sandboxes = new Map<string, SandboxView>();
  for (const [container, state] of listed.split('\n').filter(Boolean).map((line) => line.split(' '))) {
    const id = container.slice(name.length + 1, container.lastIndexOf('-'));
    const phase = container.slice(container.lastIndexOf('-') + 1);
    if (phase === 'work') continue;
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

function kube<T>(path: string): Promise<T> {
  const { promise, resolve, reject } = Promise.withResolvers<T>();
  const request = kubeRequest(path, (response) => {
    const chunks: Buffer[] = [];
    response.on('data', (chunk: Buffer) => chunks.push(chunk));
    response.on('error', reject);
    response.on('end', () => {
      const body = JSON.parse(Buffer.concat(chunks).toString() || '{}');
      if ((response.statusCode ?? HTTP_OK) < HTTP_REDIRECT_START) return resolve(body);
      reject(new Error(body.message ?? `kubernetes answered ${response.statusCode}`));
    });
  });
  request.on('error', reject);
  return promise;
}
