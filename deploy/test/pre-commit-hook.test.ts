import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

const hookSource = join(import.meta.dirname, '..', '..', '.githooks', 'pre-commit');
const hasRsvg = spawnSync('sh', ['-c', 'command -v rsvg-convert']).status === 0;
const skipRender = hasRsvg ? false : 'rsvg-convert is not installed';

function which(tool: string): string {
  return spawnSync('sh', ['-c', `command -v ${tool}`], { encoding: 'utf8' }).stdout.trim();
}

// A bin directory holding only the tools the hook needs, never rsvg-convert.
function binWithoutRsvg(root: string): string {
  const bin = join(root, 'bin');
  mkdirSync(bin);
  for (const tool of ['git', 'sh', 'mktemp', 'grep', 'rm']) {
    const path = which(tool);
    if (path.startsWith('/')) symlinkSync(path, join(bin, tool));
  }
  return bin;
}

function makeRepo(): string {
  const repo = mkdtempSync(join(tmpdir(), 'pre-commit-'));
  const git = (...args: string[]) => {
    const r = spawnSync('git', args, { cwd: repo, encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
  };
  git('init', '-q');
  git('config', 'user.name', 'Test');
  git('config', 'user.email', 'test@example.com');
  git('config', 'commit.gpgsign', 'false');
  copyFileSync(hookSource, join(repo, '.git', 'hooks', 'pre-commit'));
  chmodSync(join(repo, '.git', 'hooks', 'pre-commit'), 0o755);
  return repo;
}

function commit(repo: string, files: Record<string, string>, path?: string) {
  for (const [name, content] of Object.entries(files)) writeFileSync(join(repo, name), content);
  spawnSync('git', ['add', '-A'], { cwd: repo });
  const env = path === undefined ? process.env : { ...process.env, PATH: path };
  return spawnSync('git', ['commit', '-q', '-m', 'test'], { cwd: repo, encoding: 'utf8', env });
}

function commitCount(repo: string): number {
  const r = spawnSync('git', ['rev-list', '--count', 'HEAD'], { cwd: repo, encoding: 'utf8' });
  return r.status === 0 ? Number(r.stdout.trim()) : 0;
}

const validSvg = '<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"><rect width="10" height="10"/></svg>';

test('the committed hook file is executable', () => {
  assert.ok(statSync(hookSource).mode & 0o111, '.githooks/pre-commit must be mode 755');
});

test('a commit without architecture.svg passes even when rsvg-convert is missing', () => {
  const repo = makeRepo();
  try {
    const r = commit(repo, { 'a.txt': 'x' }, binWithoutRsvg(repo));
    assert.equal(r.status, 0, r.stderr);
    assert.equal(commitCount(repo), 1);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test('a staged architecture.svg with rsvg-convert missing is blocked with an install hint', () => {
  const repo = makeRepo();
  try {
    const r = commit(repo, { 'architecture.svg': validSvg }, binWithoutRsvg(repo));
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /rsvg-convert not found/);
    assert.equal(commitCount(repo), 0);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test('a staged well-formed architecture.svg commits', { skip: skipRender }, () => {
  const repo = makeRepo();
  try {
    const r = commit(repo, { 'architecture.svg': validSvg });
    assert.equal(r.status, 0, r.stderr);
    assert.equal(commitCount(repo), 1);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test('a staged broken architecture.svg blocks the commit', { skip: skipRender }, () => {
  const repo = makeRepo();
  try {
    const r = commit(repo, { 'architecture.svg': '<svg><g></svg>' });
    assert.notEqual(r.status, 0);
    assert.equal(commitCount(repo), 0);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});
