import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { freshBase, installSkeleton, mergeFeature, promote, skeletonCandidate, type Repo } from '../integrator.ts';

// A host's global git config (commit signing, hooks) must not leak into the test's merges and commits.
process.env.GIT_CONFIG_GLOBAL = '/dev/null';
process.env.GIT_CONFIG_NOSYSTEM = '1';

test('merges green branches one at a time, refuses stale promotions and reports conflicts without touching integration', async () => {
  const { origin, branches } = makeOrigin();
  const repo: Repo = { dir: mkdtempSync(join(tmpdir(), 'integrator-')), url: origin, podName: 'integrator-0' };

  const greet = await mergeFeature(repo, branches.greet);
  const count = await mergeFeature(repo, branches.count);
  assert.equal(greet.status, 'merged');
  assert.equal(count.status, 'merged');
  if (greet.status !== 'merged' || count.status !== 'merged') return;
  assert.equal(greet.sameTree, true);

  assert.deepEqual(await promote(repo, greet.candidate), { integration: greet.candidate });
  assert.match(String((await promote(repo, count.candidate) as { error?: string }).error), /integration moved/);
  assert.equal(git(origin, 'for-each-ref', 'refs/candidates'), '');

  const countAgain = await mergeFeature(repo, branches.count);
  assert.equal(countAgain.status, 'merged');
  if (countAgain.status !== 'merged') return;
  assert.equal(countAgain.base, greet.candidate);
  assert.equal(countAgain.sameTree, false);
  assert.deepEqual(await promote(repo, countAgain.candidate), { integration: countAgain.candidate });

  assert.deepEqual(await mergeFeature(repo, branches.clash), { status: 'conflict', files: ['README.md'] });
  assert.equal(git(origin, 'rev-parse', 'integration'), countAgain.candidate);
  assert.equal((await mergeFeature(repo, branches.greet)).status, 'already integrated');
});

function orphanBranch(origin: string) {
  const seed = mkdtempSync(join(tmpdir(), 'orphan-'));
  git(seed, 'clone', origin, '.');
  git(seed, 'checkout', '--orphan', 'other');
  git(seed, 'rm', '-rf', '.');
  commit(seed, 'other.txt', 'unrelated\n');
  const name = 'agents/coder-3/other';
  git(seed, 'push', 'origin', `HEAD:refs/heads/${name}`);
  return { feature: 'other', branch: name, sha: git(seed, 'rev-parse', 'HEAD') };
}

test('a conflict aborts the merge and leaves the working tree clean', async () => {
  const { origin, branches } = makeOrigin();
  const repo: Repo = { dir: mkdtempSync(join(tmpdir(), 'integrator-')), url: origin, podName: 'integrator-0' };
  const greet = await mergeFeature(repo, branches.greet);
  assert.equal(greet.status, 'merged');
  if (greet.status !== 'merged') return;
  await promote(repo, greet.candidate);
  assert.deepEqual(await mergeFeature(repo, branches.clash), { status: 'conflict', files: ['README.md'] });
  assert.equal(git(repo.dir, 'status', '--porcelain'), '');
  assert.throws(() => git(repo.dir, 'rev-parse', '--verify', '--quiet', 'MERGE_HEAD'));
});

test('a merge of unrelated histories throws instead of reporting a conflict', async () => {
  const { origin } = makeOrigin();
  const other = orphanBranch(origin);
  const repo: Repo = { dir: mkdtempSync(join(tmpdir(), 'integrator-')), url: origin, podName: 'integrator-0' };
  await assert.rejects(mergeFeature(repo, other), /unrelated histories/);
  assert.equal(git(repo.dir, 'status', '--porcelain'), '');
  assert.throws(() => git(repo.dir, 'rev-parse', '--verify', '--quiet', 'MERGE_HEAD'));
});

test('a merge that fails without conflicts aborts the merge in progress and throws with git stderr', async () => {
  const { origin, branches } = makeOrigin();
  const repo: Repo = { dir: mkdtempSync(join(tmpdir(), 'integrator-')), url: origin, podName: 'integrator-0' };
  await freshBase(repo);
  const hook = join(repo.dir, '.git', 'hooks', 'pre-merge-commit');
  writeFileSync(hook, '#!/bin/sh\necho hook says no >&2\nexit 1\n');
  chmodSync(hook, 0o755);
  await assert.rejects(mergeFeature(repo, branches.greet), /hook says no/);
  assert.equal(git(repo.dir, 'status', '--porcelain'), '');
  assert.throws(() => git(repo.dir, 'rev-parse', '--verify', '--quiet', 'MERGE_HEAD'));
});

test('the skeleton writes absent files in one commit, leaves existing ones and commits nothing the second time', async () => {
  const { origin } = makeOrigin();
  const repo: Repo = { dir: mkdtempSync(join(tmpdir(), 'integrator-')), url: origin, podName: 'integrator-0' };
  const files = [{ path: 'server.js', content: 'listen();\n' }, { path: 'README.md', content: 'replaced\n' }, { path: 'features/a.js', content: 'a\n' }];
  assert.deepEqual(await installSkeleton(repo, files), { written: ['server.js', 'features/a.js'], unchanged: ['README.md'] });
  assert.equal(git(origin, 'log', '-1', '--format=%s', 'integration'), 'chore: shared skeleton');
  assert.equal(git(origin, 'show', 'integration:server.js'), 'listen();');
  assert.equal(git(origin, 'show', 'integration:features/a.js'), 'a');
  assert.equal(git(origin, 'show', 'integration:README.md'), 'app');
  const head = git(origin, 'rev-parse', 'integration');
  assert.deepEqual(await installSkeleton(repo, files), { written: [], unchanged: ['server.js', 'README.md', 'features/a.js'] });
  assert.equal(git(origin, 'rev-parse', 'integration'), head);
});

test('a skeleton candidate holds the files on a candidate ref, leaves integration alone and protects no path', async () => {
  const { origin, branches } = makeOrigin();
  const repo: Repo = { dir: mkdtempSync(join(tmpdir(), 'integrator-')), url: origin, podName: 'integrator-0' };
  const before = git(origin, 'for-each-ref', '--format=%(objectname)', 'refs/heads/integration');
  const { candidate } = await skeletonCandidate(repo, [{ path: 'server.js', content: 'listen();\n' }, { path: 'README.md', content: 'x\n' }]);
  assert.equal(git(origin, 'show', `${candidate}:server.js`), 'listen();');
  assert.equal(git(origin, 'for-each-ref', '--format=%(objectname)', 'refs/candidates'), candidate);
  assert.equal(git(origin, 'for-each-ref', '--format=%(objectname)', 'refs/heads/integration'), before);
  assert.equal((await mergeFeature(repo, branches.greet)).status, 'merged');
});

test('a candidate that changes a skeleton path is refused with the path, one that leaves them alone merges', async () => {
  const { origin, branches } = makeOrigin();
  const repo: Repo = { dir: mkdtempSync(join(tmpdir(), 'integrator-')), url: origin, podName: 'integrator-0' };
  await installSkeleton(repo, [{ path: 'server.js', content: 'listen();\n' }, { path: 'README.md', content: 'x\n' }]);
  assert.deepEqual(await mergeFeature(repo, branches.greet), { status: 'skeleton', paths: ['README.md'] });
  assert.equal(git(origin, 'for-each-ref', 'refs/candidates'), '');
  assert.equal((await mergeFeature(repo, branches.count)).status, 'merged');
});

function makeOrigin() {
  const origin = mkdtempSync(join(tmpdir(), 'origin-'));
  const seed = mkdtempSync(join(tmpdir(), 'seed-'));
  git(origin, 'init', '--bare', '--initial-branch=main');
  git(seed, 'clone', origin, '.');
  commit(seed, 'README.md', 'app\n');
  git(seed, 'push', 'origin', 'HEAD:main');
  const branch = (pod: string, feature: string, file: string, text: string) => {
    git(seed, 'checkout', '-B', feature, 'origin/main');
    commit(seed, file, text);
    const name = `agents/${pod}/${feature}`;
    git(seed, 'push', 'origin', `HEAD:refs/heads/${name}`);
    return { feature, branch: name, sha: git(seed, 'rev-parse', 'HEAD') };
  };
  return {
    origin,
    branches: {
      greet: branch('coder-0', 'greet', 'README.md', 'app with greet\n'),
      count: branch('coder-1', 'count', 'count.js', 'export const count = 0;\n'),
      clash: branch('coder-2', 'clash', 'README.md', 'app with clash\n'),
    },
  };
}

function commit(dir: string, file: string, text: string): void {
  writeFileSync(join(dir, file), text);
  git(dir, 'add', file);
  git(dir, '-c', 'user.name=seed', '-c', 'user.email=seed@test', 'commit', '--message', `add ${file}`);
}

function git(dir: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}
