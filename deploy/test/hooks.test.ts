import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { CODE_HOOK, installHook } from '../hooks.ts';

const IDENTITY = ['-c', 'user.name=t', '-c', 'user.email=t@t.invalid', '-c', 'commit.gpgsign=false'];
let root: string;
let bare: string;
let work: string;

function git(cwd: string, args: string[], pod?: string) {
  const env = { ...process.env };
  delete env.POD_NAME;
  if (pod) env.POD_NAME = pod;
  const result = spawnSync('git', [...IDENTITY, ...args], { cwd, env, encoding: 'utf8' });
  return { ok: result.status === 0, out: result.stdout.trim(), err: result.stderr };
}

function commit(message: string): void {
  assert.ok(git(work, ['commit', '--allow-empty', '-m', message]).ok);
}

function push(pod: string, ref: string, force = false) {
  return git(work, ['push', ...(force ? ['--force'] : []), bare, `HEAD:${ref}`], pod);
}

describe('code repository update hook', () => {
  before(() => {
    root = mkdtempSync(join(tmpdir(), 'hooks-test-'));
    bare = join(root, 'code.git');
    work = join(root, 'work');
    assert.ok(git(root, ['init', '--quiet', '--bare', '--initial-branch=main', bare]).ok);
    assert.ok(git(root, ['init', '--quiet', '--initial-branch=main', work]).ok);
    commit('start');
    assert.ok(git(work, ['push', bare, 'HEAD:refs/heads/main']).ok); // no POD_NAME: the operator
    installHook(bare, CODE_HOOK);
  });

  after(() => rmSync(root, { recursive: true, force: true }));

  it('accepts a coder pushing to its own branch', () => {
    assert.ok(push('coder-1', 'refs/heads/agents/coder-1/feature').ok);
  });

  it('refuses a coder pushing to another coder\'s branch', () => {
    const result = push('coder-1', 'refs/heads/agents/coder-2/feature');
    assert.equal(result.ok, false);
    assert.match(result.err, /coder-1 may not update/);
  });

  it('refuses a coder pushing to main', () => {
    commit('change main');
    assert.equal(push('coder-1', 'refs/heads/main').ok, false);
  });

  it('accepts the integrator pushing to integration, forced or not', () => {
    assert.ok(push('integrator-1', 'refs/heads/integration').ok);
    assert.ok(git(work, ['reset', '--hard', 'HEAD~1']).ok);
    commit('diverging');
    assert.equal(push('integrator-1', 'refs/heads/integration').ok, false); // not fast-forward without force
    assert.ok(push('integrator-1', 'refs/heads/integration', true).ok);
  });

  it('refuses a coder force-pushing to integration', () => {
    const before = git(bare, ['rev-parse', 'integration']).out;
    assert.ok(git(work, ['reset', '--hard', 'HEAD~1']).ok);
    commit('rewritten');
    assert.equal(push('coder-1', 'refs/heads/integration', true).ok, false);
    assert.equal(git(bare, ['rev-parse', 'integration']).out, before);
  });
});
