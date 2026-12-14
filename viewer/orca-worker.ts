// Runs viewer/server.ts of the workspace's repository for each repository a viewer tab shows, and relays its events.
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import http from 'node:http';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import type { OrcaWorkerApi } from 'orca/worker';

const SERVER = join('viewer', 'server.ts');
const LOOPBACK = '127.0.0.1';
const PULSE_KEEP_MS = 5_000;
const EVENT_PREFIX = 'event: ';
const DATA_PREFIX = 'data: ';

type Pulse = { seq: number; at: number } & Record<string, unknown>;
type Viewer = { child: ChildProcess; state: unknown[] | null; pulses: Pulse[]; seq: number; port?: number; error?: string };
type Request = { workspaceId: string; after: number };
type LogsRequest = { workspaceId: string; factory: string; node: string };
type CommandRelay = { workspaceId: string; path: string; body: object };
const COMMAND_PATHS = new Set(['/commands', '/setup']);
// Must match CONTROL_HEADER in viewer/commands.ts.
const CONTROL_HEADER = 'x-factory-viewer';

const viewers = new Map<string, Viewer>();

export default function activate(orca: OrcaWorkerApi): void {
  orca.panels.handle('factories', async (input) => {
    const { workspaceId, after } = input as Request;
    const repo = await repositoryOf(orca, workspaceId);
    const viewer = viewers.get(repo) ?? start(repo);
    if (viewer.error) throw new Error(viewer.error);
    const since = after > viewer.seq ? 0 : after;
    return { state: viewer.state, seq: viewer.seq, pulses: viewer.pulses.filter((pulse) => pulse.seq > since) };
  });
  orca.panels.handle('logs', async (input) => {
    const { workspaceId, factory, node } = input as LogsRequest;
    const port = viewers.get(await repositoryOf(orca, workspaceId))?.port;
    if (!port) return [];
    const response = await fetch(`http://${LOOPBACK}:${port}/logs?${new URLSearchParams({ factory, node })}`);
    if (!response.ok) throw new Error(await response.text());
    return response.json();
  });
  orca.panels.handle('command', async (input) => {
    const { workspaceId, path, body } = input as CommandRelay;
    if (!COMMAND_PATHS.has(path)) throw new Error(`no command route ${path}`);
    const port = viewers.get(await repositoryOf(orca, workspaceId))?.port;
    if (!port) throw new Error('the viewer is still starting');
    const headers = { 'Content-Type': 'application/json', [CONTROL_HEADER]: '1' };
    const response = await fetch(`http://${LOOPBACK}:${port}${path}`, { method: 'POST', headers, body: JSON.stringify(body) });
    const answer = (await response.json()) as { error?: string };
    if (!response.ok) throw new Error(answer.error ?? `the viewer answered ${response.status}`);
    return answer;
  });
}

export function deactivate(): void {
  for (const viewer of viewers.values()) viewer.child.kill();
}

async function repositoryOf(orca: OrcaWorkerApi, workspaceId: string): Promise<string> {
  const { workspaces } = await orca.host.call('workspace.list');
  const workspace = workspaces.find((candidate) => candidate.id === workspaceId);
  if (!workspace) throw new Error('the workspace is gone');
  if (!existsSync(join(workspace.path, SERVER))) throw new Error(`no ${SERVER} in ${workspace.name}: open an ai-factory workspace`);
  return workspace.path;
}

// `node` comes from Orca's PATH; the server needs a Node that runs TypeScript, as package.json's engines say.
function start(repo: string): Viewer {
  const child = spawn('node', [SERVER], { cwd: repo, env: { ...process.env, FACTORY_REPO: repo, PORT: '0', LISTEN_HOST: LOOPBACK }, stdio: ['ignore', 'pipe', 'pipe'] });
  const viewer: Viewer = { child, state: null, pulses: [], seq: 0 };
  viewers.set(repo, viewer);
  createInterface({ input: child.stdout! }).on('line', (line) => {
    const entry = JSON.parse(line) as { event?: string; port?: number };
    if (entry.event === 'started' && entry.port) follow(viewer, entry.port);
  });
  const stderr: string[] = [];
  child.stderr!.on('data', (chunk: Buffer) => stderr.push(chunk.toString()));
  child.on('error', (error) => { viewer.error = `cannot start node: ${error.message}`; });
  child.on('exit', (code) => {
    viewer.error ??= `viewer/server.ts exited with ${code}: ${stderr.join('').trim()}`;
    setTimeout(() => viewers.delete(repo), PULSE_KEEP_MS);
  });
  return viewer;
}

function follow(viewer: Viewer, port: number): void {
  viewer.port = port;
  http.get({ host: LOOPBACK, port, path: '/events' }, (response) => {
    let event = '';
    createInterface({ input: response }).on('line', (line) => {
      if (line.startsWith(EVENT_PREFIX)) event = line.slice(EVENT_PREFIX.length);
      else if (line.startsWith(DATA_PREFIX)) receive(viewer, event, JSON.parse(line.slice(DATA_PREFIX.length)));
    });
  });
}

function receive(viewer: Viewer, event: string, data: unknown): void {
  if (event === 'state') viewer.state = data as unknown[];
  if (event !== 'pulse') return;
  const now = Date.now();
  viewer.pulses = viewer.pulses.filter((pulse) => now - pulse.at < PULSE_KEEP_MS);
  viewer.pulses.push({ ...(data as Record<string, unknown>), seq: ++viewer.seq, at: now });
}
