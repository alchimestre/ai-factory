import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runGit } from './coder.ts';

// The tip SHA of `branch` on the remote `repo`, or null when the branch does not exist there.
// A git failure (network, auth, unknown remote) throws: it is not the same as a missing branch.
export async function branchTip(repo: string, branch: string): Promise<string | null> {
  const ref = `refs/heads/${branch}`;
  const listing = await runGit('orchestrator', process.cwd(), ['ls-remote', '--heads', repo, ref]);
  for (const line of listing.split('\n')) {
    const [sha, name] = line.trim().split(/\s+/);
    if (name === ref && sha) return sha;
  }
  return null;
}

// The newest commit `branch` and `integration` share on the remote `repo`: the integration state the branch builds on, whether or not integration moved since.
export async function mergeBase(repo: string, branch: string, integration: string): Promise<string> {
  const scratch = await mkdtemp(join(tmpdir(), 'merge-base-'));
  try {
    await runGit('orchestrator', scratch, ['init', '--quiet', '--bare']);
    await runGit('orchestrator', scratch, ['fetch', '--quiet', '--no-tags', repo, `+refs/heads/${branch}:refs/heads/feature`, `+refs/heads/${integration}:refs/heads/integration`]);
    return await runGit('orchestrator', scratch, ['merge-base', 'feature', 'integration']);
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}
