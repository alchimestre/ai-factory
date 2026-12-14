// What the viewer may run of deploy/local.ts, and for whom.
import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

export const FACTORY_COMMANDS = ['up', 'run', 'down', 'destroy'];
// They stop whatever the factory is doing, so they never wait for the command in flight.
export const STOPPING_COMMANDS = new Set(['down', 'destroy']);
export const CONTROL_HEADER = 'x-factory-viewer';
const PROJECT_DIRS = ['projects', 'bench/specs'];
const SETUP_FILE = /^(?:factory|factories\/[a-z0-9-]+)\.yaml$/;
const LOOPBACK_ADDRESSES = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);
const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

export type CommandRequest = { factory?: unknown; command?: unknown; project?: unknown; file?: unknown };
type Refusal = { error: string };

// Another origin cannot send the header without a preflight the viewer never answers; the Host check stops DNS rebinding.
export function isLocalCaller(remoteAddress: string | undefined, host: string | undefined, header: string | string[] | undefined): boolean {
  const hostname = (host ?? '').replace(/:\d+$/, '');
  return LOOPBACK_ADDRESSES.has(remoteAddress ?? '') && LOOPBACK_HOSTS.has(hostname) && header === '1';
}

// The directories `run` accepts, relative to the repository: each holds a spec.md.
export function runnableProjects(repo: string): string[] {
  return PROJECT_DIRS.flatMap((dir) => {
    const full = join(repo, dir);
    if (!existsSync(full)) return [];
    return readdirSync(full).filter((name) => existsSync(join(full, name, 'spec.md'))).map((name) => `${dir}/${name}`);
  });
}

// The deploy/local.ts arguments for one factory's command; `files` maps each declared factory to its file.
export function commandArgs(request: CommandRequest, files: Map<string, string>, projects: string[]): string[] | Refusal {
  const { factory, command, project } = request;
  const file = typeof factory === 'string' ? files.get(factory) : undefined;
  if (!file) return { error: `no factory ${String(factory)}` };
  if (typeof command !== 'string' || !FACTORY_COMMANDS.includes(command)) return { error: `unknown command ${String(command)}` };
  if (command !== 'run') return [command, file];
  if (typeof project !== 'string' || !projects.includes(project)) return { error: `no project ${String(project)}` };
  return [command, file, project];
}

export function setupArgs(request: CommandRequest): string[] | Refusal {
  const { file } = request;
  if (typeof file !== 'string' || !SETUP_FILE.test(file)) return { error: 'the file must be factory.yaml or factories/<name>.yaml' };
  return ['setup', file];
}
