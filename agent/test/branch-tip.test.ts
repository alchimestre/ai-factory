import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { branchTip, mergeBase } from '../branch-tip.ts';

// A host's global git config (commit signing, hooks) must not leak into the test's merges and commits.
process.env.GIT_CONFIG_GLOBAL = '/dev/null';
process.env.GIT_CONFIG_NOSYSTEM = '1';

const dir = mkdtempSync(join(tmpdir(), 'branch-tip-'));
const git = (...args: string[]) => execFileSync('git', ['-C', dir, '-c', 'user.name=test', '-c', 'user.email=test@example.com', ...args], { encoding: 'utf8' }).trim();
git('init', '--quiet', '--initial-branch=main');
git('commit', '--quiet', '--allow-empty', '-m', 'first');
git('branch', 'agents/coder-0/greet');
git('commit', '--quiet', '--allow-empty', '-m', 'second');

test('the tip of an existing branch is its commit SHA', async () => {
  assert.equal(await branchTip(dir, 'agents/coder-0/greet'), git('rev-parse', 'agents/coder-0/greet'));
  assert.equal(await branchTip(dir, 'main'), git('rev-parse', 'main'));
});

test('a branch that does not exist is null, and a name that only ends like one is not it', async () => {
  assert.equal(await branchTip(dir, 'agents/coder-0/missing'), null);
  assert.equal(await branchTip(dir, 'greet'), null);
});

test('an unknown remote throws instead of answering null', async () => {
  await assert.rejects(branchTip(join(dir, 'nowhere'), 'main'));
});

test('the merge base is the newest integration commit a branch contains, even after integration moved on', async () => {
  const repo = mkdtempSync(join(tmpdir(), 'merge-base-'));
  const run = (...args: string[]) => execFileSync('git', ['-C', repo, '-c', 'user.name=test', '-c', 'user.email=test@example.com', ...args], { encoding: 'utf8' }).trim();
  run('init', '--quiet', '--initial-branch=integration');
  run('commit', '--quiet', '--allow-empty', '-m', 'first');
  run('checkout', '--quiet', '-b', 'agents/coder-0/greet');
  run('commit', '--quiet', '--allow-empty', '-m', 'feature work');
  run('checkout', '--quiet', 'integration');
  run('commit', '--quiet', '--allow-empty', '-m', 'other feature');
  const merged = run('rev-parse', 'HEAD');
  run('checkout', '--quiet', 'agents/coder-0/greet');
  run('merge', '--quiet', '--no-edit', 'integration');
  run('checkout', '--quiet', 'integration');
  run('commit', '--quiet', '--allow-empty', '-m', 'a third feature, after the merge');
  assert.equal(await mergeBase(repo, 'agents/coder-0/greet', 'integration'), merged);
});
