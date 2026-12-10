// Removes a local factory completely: its agents, its Docker containers and volumes, and its data directory.
import { rmSync } from 'node:fs';

export const LABEL_KEY = 'factory.local';

export type Exit = { code: number; output: string };
export type Runner = (args: string[]) => Promise<Exit>;
export type Destroyer = {
  name: string;
  home: string;
  docker: Runner;
  down: () => Promise<void>;
  removeDir?: (path: string) => void;
  stderr?: (message: string) => void;
};

// The factory name becomes a path and a label value, so it must not leave .factory.
export function invalidName(name: string): string | undefined {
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
  const filter = ['--filter', `label=${LABEL_KEY}=${name}`];
  const steps: [string[], string[]][] = [
    [['ps', '-a', '--quiet', ...filter], ['rm', '-f']],
    [['volume', 'ls', '--quiet', ...filter], ['volume', 'rm']],
  ];
  for (const [list, remove] of steps) {
    const listed = await docker(list);
    if (listed.code !== 0) {
      fail(`docker ${list.join(' ')} failed: ${listed.output.trim()}`);
      continue;
    }
    const ids = listed.output.split(/\s+/).filter(Boolean);
    if (!ids.length) continue;
    const removed = await docker([...remove, ...ids]);
    if (removed.code !== 0) fail(`docker ${remove.join(' ')} failed: ${removed.output.trim()}`);
  }
  try {
    removeDir(home);
  } catch (error) {
    fail(`cannot remove ${home}: ${(error as Error).message}`);
  }
  if (!failed) console.log(`${name} destroyed`);
  return failed ? 1 : 0;
}
