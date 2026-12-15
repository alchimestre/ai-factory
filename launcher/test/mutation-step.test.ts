import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { BASE_DIR, buildScript, MUTATION_SCORE_FLOOR } from '../sandbox.ts';

const unchanged = 'export const a = 1;\n';

// A work tree with `a.js` and `src/b.js` unchanged from the base commit, plus the `edits` made since; npx is a fake that records its arguments and exits with `mutationStatus`.
function sandbox({ mutationStatus = 0, edits = {}, withBase = true, repoBuild }: { mutationStatus?: number; edits?: Record<string, string>; withBase?: boolean; repoBuild?: string } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'mutation-step-'));
  const work = join(root, 'work');
  const bin = join(root, 'bin');
  mkdirSync(join(work, 'src'), { recursive: true });
  mkdirSync(join(work, 'factory'));
  mkdirSync(bin);
  const base = { 'a.js': unchanged, 'src/b.js': unchanged, 'README.md': 'x' };
  if (withBase) {
    mkdirSync(join(work, BASE_DIR, 'src'), { recursive: true });
    for (const [file, text] of Object.entries(base)) writeFileSync(join(work, BASE_DIR, file), text);
  }
  for (const [file, text] of Object.entries({ ...base, ...edits })) writeFileSync(join(work, file), text);
  writeFileSync(join(bin, 'npx'), `#!/bin/sh\necho "$@" > ${root}/npx-args\nfor last; do :; done\ncp "$last" ${root}/config.json\nexit ${mutationStatus}\n`);
  chmodSync(join(bin, 'npx'), 0o755);
  if (repoBuild !== undefined) writeFileSync(join(work, 'factory', 'build'), repoBuild);
  return { root, work, bin, args: () => (existsSync(join(root, 'npx-args')) ? readFileSync(join(root, 'npx-args'), 'utf8').trim() : undefined) };
}

function build(buildCommand: string, { work, bin }: { work: string; bin: string }) {
  return spawnSync('sh', ['-c', buildScript({ buildCommand })], { cwd: work, env: { ...process.env, PATH: `${bin}:${process.env.PATH}` } });
}

test('only the files that differ from the base are mutated, and a failing mutation run fails the build', () => {
  const changed = sandbox({ mutationStatus: 1, edits: { 'src/b.js': 'export const b = 2;\n', 'README.md': 'y' } });
  assert.equal(build('true', changed).status, 1);
  const args = changed.args() ?? '';
  assert.match(args, /--mutate src\/b\.js,!/);
  assert.doesNotMatch(args, /a\.js|README/);
  assert.equal(build('true', sandbox({ edits: { 'a.js': 'export const a = 2;\n' } })).status, 0);
});

test('a new file counts as changed', () => {
  const added = sandbox({ edits: { 'src/new.js': 'export const n = 1;\n' } });
  build('true', added);
  assert.match(added.args() ?? '', /--mutate src\/new\.js,!/);
});

test('nothing runs when no source file differs, or when there is no base commit', () => {
  const same = sandbox({ mutationStatus: 1, edits: { 'README.md': 'y' } });
  assert.equal(build('true', same).status, 0);
  assert.equal(same.args(), undefined);
  const noBase = sandbox({ mutationStatus: 1, withBase: false, edits: { 'a.js': 'export const a = 2;\n' } });
  assert.equal(build('true', noBase).status, 0);
  assert.equal(noBase.args(), undefined);
});

test('the base commit is gone before the build runs', () => {
  const run = sandbox({ edits: { 'a.js': 'export const a = 2;\n' } });
  assert.equal(build(`test ! -e ${BASE_DIR}`, run).status, 0);
});

test('a repository factory/build does not skip the mutation step', () => {
  const failing = sandbox({ mutationStatus: 1, repoBuild: 'true', edits: { 'a.js': 'export const a = 2;\n' } });
  assert.equal(build('true', failing).status, 1);
});

test('a failed build does not reach the mutation step', () => {
  const broken = sandbox({ edits: { 'a.js': 'export const a = 2;\n' } });
  assert.notEqual(build('false', broken).status, 0);
  assert.equal(broken.args(), undefined);
});

test('the mutation run is configured to break under the score floor and to leave tests and the loader alone', () => {
  const run = sandbox({ edits: { 'a.js': 'export const a = 2;\n' } });
  build('true', run);
  const config = JSON.parse(readFileSync(join(run.root, 'config.json'), 'utf8'));
  assert.equal(config.thresholds.break, MUTATION_SCORE_FLOOR);
  const args = run.args() ?? '';
  for (const glob of ['**/*.test.*', 'test/**', 'factory/**', 'server.js']) assert.ok(args.includes(`,!${glob}`), glob);
});

test('several changed files go in one list, with the exclusions after them as one --mutate value', () => {
  const run = sandbox({ edits: { 'a.js': 'export const a = 2;\n', 'src/b.js': 'export const b = 2;\n', 'src/c.ts': 'export const c = 1;\n' } });
  build('true', run);
  const args = run.args() ?? '';
  assert.equal(args.match(/--mutate/g)?.length, 1);
  const [, list] = args.match(/--mutate (\S+)/) ?? [];
  const entries = list.split(',');
  assert.deepEqual(entries.filter((entry) => !entry.startsWith('!')).sort(), ['a.js', 'src/b.js', 'src/c.ts']);
  assert.ok(entries.findIndex((entry) => entry.startsWith('!')) > entries.findLastIndex((entry) => !entry.startsWith('!')));
});
