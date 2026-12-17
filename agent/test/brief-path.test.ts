import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { briefNamesPath } from '../coder.ts';
import { gitExists } from '../reviewer.ts';

test('a brief names a path when it contains the path', () => {
  assert.equal(briefNamesPath('edit src/a.ts', 'src/a.ts'), true);
});

test('a missing brief names no path', () => {
  assert.equal(briefNamesPath(undefined, 'src/a.ts'), false);
});

test('an empty brief names no path', () => {
  assert.equal(briefNamesPath('', 'x'), false);
});

test('a commit that looks like an option finds nothing and runs no git', () => {
  const dir = mkdtempSync(join(tmpdir(), 'optcommit-'));
  execFileSync('git', ['-C', dir, 'init', '-q']);
  const out = join(dir, 'pwned');
  assert.equal(gitExists(dir, `--output=${out}`)('a/b.ts'), null);
  assert.equal(gitExists(dir, `--output=${out}`)('someName'), null);
  assert.equal(gitExists(dir, '-abc')('a/b.ts'), null);
  assert.equal(existsSync(out), false);
});

test('a hex commit still finds a path and an identifier', () => {
  const dir = mkdtempSync(join(tmpdir(), 'hexcommit-'));
  const git = (...args: string[]) => execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8' }).trim();
  git('init', '-q');
  mkdirSync(join(dir, 'src'));
  writeFileSync(join(dir, 'src', 'a.ts'), 'export const thing = 1;\n');
  git('add', '.');
  git('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'x');
  const exists = gitExists(dir, git('rev-parse', 'HEAD'));
  assert.equal(exists('src/a.ts'), 'src/a.ts');
  assert.equal(exists('thing'), 'src/a.ts');
});
