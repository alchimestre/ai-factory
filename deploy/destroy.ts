// Removes a local factory completely: its agents, its Docker containers and volumes, and its data directory.
import { rmSync } from 'node:fs';

export const LABEL_KEY = 'factory.local';

export type Exit = { code: number; output: string };
type Runner = (args: string[]) => Promise<Exit>;
type Destroyer = {
  name: string;
  home: string;
  docker: Runner;
  down: () => Promise<void>;
  removeDir?: (path: string) => void;
  stderr?: (message: string) => void;
};

const filterOf = (name: string) => ['--filter', `label=${LABEL_KEY}=${name}`];

// Lists what a docker command finds and removes it all; returns the failure message, or undefined once everything is removed.
async function sweep(docker: Runner, list: string[], remove: string[]): Promise<string | undefined> {
  const listed = await docker(list);
  if (listed.code !== 0) return `docker ${list.join(' ')} failed: ${listed.output.trim()}`;
  const ids = listed.output.split(/\s+/).filter(Boolean);
  if (!ids.length) return undefined;
  const removed = await docker([...remove, ...ids]);
  return removed.code !== 0 ? `docker ${remove.join(' ')} failed: ${removed.output.trim()}` : undefined;
}

// Removes the containers a factory's launcher left behind.
export function removeContainers(name: string, docker: Runner): Promise<string | undefined> {
  return sweep(docker, ['ps', '-a', '--quiet', ...filterOf(name)], ['rm', '-f']);
}

// The factory name becomes a path and a label value, so it must not leave .factory.
function invalidName(name: string): string | undefined {
  if (!name || name.includes('/') || name.includes('\\') || name === '.' || name === '..') return `invalid factory name "${name}"`;
  return undefined;
}

// Returns the exit status: 1 if anything failed, else 0.
export async function destroyFactory({ name, home, docker, down, removeDir = (path) => rmSync(path, { recursive: true, force: true }), stderr = console.error }: Destroyer): Promise<number> {
  const problem = invalidName(name);
  if (problem) {
    stderr(`${problem}; nothing was removed`);
    return 1;
  }
  let failed = false;
  const fail = (message: string) => {
    failed = true;
    stderr(message);
  };
  try {
    await down();
  } catch (error) {
    fail(`down failed: ${(error as Error).message}`);
  }
  const containers = await removeContainers(name, docker);
  if (containers) fail(containers);
  const volumes = await sweep(docker, ['volume', 'ls', '--quiet', ...filterOf(name)], ['volume', 'rm']);
  if (volumes) fail(volumes);
  try {
    removeDir(home);
  } catch (error) {
    fail(`cannot remove ${home}: ${(error as Error).message}`);
  }
  if (!failed) console.log(`${name} destroyed`);
  return failed ? 1 : 0;
}
