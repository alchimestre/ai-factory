import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { pushBranch, runGit } from '../coder.ts';

process.env.GIT_CONFIG_GLOBAL = '/dev/null';
process.env.GIT_CONFIG_NOSYSTEM = '1';

// A working copy cloned from a bare remote, with one pushed commit on main and a pending file.
async function workingCopy() {
  const root = mkdtempSync(join(tmpdir(), 'push-'));
  const remote = join(root, 'remote.git');
  const work = join(root, 'work');
  await runGit('pod', root, ['init', '--bare', '--initial-branch=main', remote]);
  await runGit('pod', root, ['clone', remote, work]);
  await runGit('pod', work, ['checkout', '-B', 'main']);
  writeFileSync(join(work, 'a.txt'), 'a');
  await runGit('pod', work, ['add', '--all']);
  await runGit('pod', work, ['commit', '--message', 'chore: first']);
  await runGit('pod', work, ['push', 'origin', 'HEAD']);
  writeFileSync(join(work, 'b.txt'), 'b');
  const git = (args: string[]) => runGit('pod', work, args);
  return { remote, git };
}

test('a push with a message commits pending changes, pushes them and ends the run', async () => {
  const { remote, git } = await workingCopy();
  const result = await pushBranch(git, 'feat: add b');
  assert.notEqual(result.isError, true);
  assert.deepEqual(result.control, { terminate: true });
  assert.equal(await runGit('pod', remote, ['log', '-1', '--format=%s', 'main']), 'feat: add b');
});

test('a push without a message pushes and does not end the run', async () => {
  const { remote, git } = await workingCopy();
  await git(['add', '--all']);
  await git(['commit', '--message', 'feat: add b']);
  const result = await pushBranch(git);
  assert.notEqual(result.isError, true);
  assert.equal(result.control, undefined);
  assert.equal(await runGit('pod', remote, ['log', '-1', '--format=%s', 'main']), 'feat: add b');
});

test('a failing push does not end the run', async () => {
  const { git } = await workingCopy();
  await git(['remote', 'set-url', 'origin', '/nonexistent/remote.git']);
  const result = await pushBranch(git, 'feat: add b');
  assert.equal(result.isError, true);
  assert.equal(result.control, undefined);
});
