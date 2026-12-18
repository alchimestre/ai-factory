import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { pruneJourneys, pushScenariosTo } from '../journeys.ts';

const IDENTITY = ['-c', 'user.name=t', '-c', 'user.email=t@t.invalid', '-c', 'commit.gpgsign=false'];

function git(cwd: string, args: string[]): string {
  return execFileSync('git', [...IDENTITY, ...args], { cwd, encoding: 'utf8' }).trim();
}

function bareRepo(): string {
  const repo = mkdtempSync(join(tmpdir(), 'scn-bare-'));
  git(repo, ['init', '--quiet', '--bare', '--initial-branch=main']);
  return repo;
}

function project(journeys: string[], features: string[]): string {
  const dir = mkdtempSync(join(tmpdir(), 'scn-src-'));
  for (const journey of journeys) {
    mkdirSync(join(dir, 'e2e', journey), { recursive: true });
    writeFileSync(join(dir, 'e2e', journey, 'features.txt'), 'Features: f\n');
  }
  for (const feature of features) {
    mkdirSync(join(dir, feature), { recursive: true });
    writeFileSync(join(dir, feature, '01.json'), '{}');
  }
  return dir;
}

function tree(repo: string, path: string): string[] {
  return git(repo, ['ls-tree', '--name-only', 'main', `${path}/`]).split('\n').filter((line) => line !== '');
}

const commits = (repo: string): number => Number(git(repo, ['rev-list', '--count', 'main']));

test('a later run replaces the earlier journeys in one commit and keeps feature sets', () => {
  const repo = bareRepo();
  pushScenariosTo(repo, project(['j1', 'j2'], ['feat']), '-a', git);
  const before = commits(repo);
  pushScenariosTo(repo, project(['j3'], []), '-b', git);
  assert.deepEqual(tree(repo, 'e2e'), ['e2e/j3']);
  assert.equal(commits(repo), before + 1);
  assert.deepEqual(tree(repo, 'feat-a'), ['feat-a/01.json']);
});

test('a run without journeys leaves no journey directory', () => {
  const repo = bareRepo();
  pushScenariosTo(repo, project(['j1'], []), '-a', git);
  pushScenariosTo(repo, project([], ['feat']), '-b', git);
  assert.deepEqual(tree(repo, 'e2e'), []);
});

test('pushing the same run twice makes no second commit', () => {
  const repo = bareRepo();
  const src = project(['j1'], ['feat']);
  pushScenariosTo(repo, src, '-a', git);
  const before = commits(repo);
  pushScenariosTo(repo, src, '-a', git);
  assert.equal(commits(repo), before);
});

test('pruneJourneys removes only unlisted directories and reports them', () => {
  const dir = project(['keep', 'drop'], []);
  assert.deepEqual(pruneJourneys(join(dir, 'e2e'), ['keep']), ['drop']);
  assert.equal(existsSync(join(dir, 'e2e', 'keep')), true);
  assert.equal(existsSync(join(dir, 'e2e', 'drop')), false);
});

test('pruneJourneys on a missing directory removes nothing', () => {
  assert.deepEqual(pruneJourneys(join(tmpdir(), 'no-such-e2e-dir'), []), []);
});
