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
