import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { pushBranch, pushFacts, runGit } from '../coder.ts';

process.env.GIT_CONFIG_GLOBAL = '/dev/null';
process.env.GIT_CONFIG_NOSYSTEM = '1';

const FEATURE = 'agents/pod/feature';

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
  await runGit('pod', work, ['checkout', '-b', FEATURE]);
  await runGit('pod', work, ['push', 'origin', 'HEAD']);
  writeFileSync(join(work, 'b.txt'), 'b');
  const git = (args: string[]) => runGit('pod', work, args);
  return { remote, git, work };
}

test('a push with a message commits pending changes, pushes them and ends the run', async () => {
  const { remote, git } = await workingCopy();
  const result = await pushBranch(git, 'feat: add b');
  assert.notEqual(result.isError, true);
  assert.deepEqual(result.control, { terminate: true });
  assert.equal(await runGit('pod', remote, ['log', '-1', '--format=%s', FEATURE]), 'feat: add b');
});

test('a push without a message pushes and does not end the run', async () => {
  const { remote, git } = await workingCopy();
  await git(['add', '--all']);
  await git(['commit', '--message', 'feat: add b']);
  const result = await pushBranch(git);
  assert.notEqual(result.isError, true);
  assert.equal(result.control, undefined);
  assert.equal(await runGit('pod', remote, ['log', '-1', '--format=%s', FEATURE]), 'feat: add b');
});

test('a push from a branch that is not a feature branch is refused and pushes nothing', async () => {
  const { remote, git } = await workingCopy();
  await git(['checkout', 'main']);
  const result = await pushBranch(git, 'feat: add b');
  assert.equal(result.isError, true);
  assert.match(JSON.stringify(result.output), /call git_checkout first/);
  assert.equal(result.control, undefined);
  assert.equal(await git(['log', '-1', '--format=%s']), 'chore: first');
  assert.equal(await runGit('pod', remote, ['log', '-1', '--format=%s', 'main']), 'chore: first');
});

test('a failing push does not end the run', async () => {
  const { git } = await workingCopy();
  await git(['remote', 'set-url', 'origin', '/nonexistent/remote.git']);
  const result = await pushBranch(git, 'feat: add b');
  assert.equal(result.isError, true);
  assert.equal(result.control, undefined);
});

test('pushFacts says everything is pushed only when nothing is unpushed, uncommitted or mid-merge', async () => {
  const { git } = await workingCopy();
  assert.match(await pushFacts(git), /0 commit\(s\) not on the remote; 1 uncommitted file\(s\); merge in progress: no; not everything is pushed: do not git_merge it yet\./);
  await git(['add', '--all']);
  await git(['commit', '--message', 'feat: add b']);
  assert.match(await pushFacts(git), /1 commit\(s\) not on the remote; 0 uncommitted.*do not git_merge/);
  await git(['push', 'origin', 'HEAD']);
  assert.match(await pushFacts(git), /branch agents\/pod\/feature; 0 commit\(s\) not on the remote; 0 uncommitted file\(s\); merge in progress: no; everything is pushed: git_merge agents\/pod\/feature\./);
});

test('pushFacts counts every commit of a branch the remote does not have yet', async () => {
  const { git } = await workingCopy();
  await git(['checkout', '-b', 'agents/pod/fresh']);
  assert.match(await pushFacts(git), /branch agents\/pod\/fresh; [1-9]\d* commit\(s\) not on the remote.*do not git_merge/);
});

test('pushFacts reports a merge in progress as not mergeable, whatever else is settled', async () => {
  const { git, work } = await workingCopy();
  await git(['add', '--all']);
  await git(['commit', '--message', 'feat: add b']);
  await git(['push', 'origin', 'HEAD']);
  await git(['checkout', '-b', 'other', 'HEAD~1']);
  writeFileSync(join(work, 'b.txt'), 'other');
  await git(['add', '--all']);
  await git(['commit', '--message', 'feat: other b']);
  await git(['push', 'origin', 'HEAD']);
  await git(['merge', 'agents/pod/feature']).catch(() => undefined);
  await git(['checkout', '--ours', 'b.txt']);
  await git(['add', '--all']);
  assert.match(await pushFacts(git), /merge in progress: yes; not everything is pushed: do not git_merge it yet\./);
});
