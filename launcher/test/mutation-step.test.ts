import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { parse } from 'yaml';
import { BASE_DIR, buildScript } from '../sandbox.ts';

const unchanged = 'x\n';
const shipped = (parse(readFileSync(new URL('../../extensions/node/extension.yaml', import.meta.url), 'utf8')) as { sandbox: { mutationCommand: string } }).sandbox.mutationCommand;

type Options = { mutationStatus?: number; edits?: Record<string, string>; withBase?: boolean; repoBuild?: string };

// A work tree whose files `a.js`, `src/b.js` and `README.md` equal the base commit's, plus the `edits` made since; npx is a fake that records its arguments and exits with `mutationStatus`.
function sandbox({ mutationStatus = 0, edits = {}, withBase = true, repoBuild }: Options = {}) {
  const root = mkdtempSync(join(tmpdir(), 'mutation-step-'));
  const work = join(root, 'work');
  const bin = join(root, 'bin');
  for (const dir of ['src', 'factory', 'test']) mkdirSync(join(work, dir), { recursive: true });
  mkdirSync(bin);
  const base = { 'a.js': unchanged, 'src/b.js': unchanged, 'README.md': unchanged };
  if (withBase) {
    mkdirSync(join(work, BASE_DIR, 'src'), { recursive: true });
    for (const [file, text] of Object.entries(base)) writeFileSync(join(work, BASE_DIR, file), text);
  }
  for (const [file, text] of Object.entries({ ...base, ...edits })) {
    mkdirSync(join(work, file, '..'), { recursive: true });
    writeFileSync(join(work, file), text);
  }
  writeFileSync(join(bin, 'npx'), `#!/bin/sh\necho "$@" > ${root}/npx-args\nfor last; do :; done\ncp "$last" ${root}/config.json\nexit ${mutationStatus}\n`);
  chmodSync(join(bin, 'npx'), 0o755);
  if (repoBuild !== undefined) writeFileSync(join(work, 'factory', 'build'), repoBuild);
  return { root, work, bin, args: () => (existsSync(join(root, 'npx-args')) ? readFileSync(join(root, 'npx-args'), 'utf8').trim() : undefined) };
}

function build(buildCommand: string, run: { work: string; bin: string }, mutationCommand: string | undefined = shipped) {
  return spawnSync('sh', ['-c', buildScript({ buildCommand, mutationCommand })], { cwd: run.work, env: { ...process.env, PATH: `${run.bin}:${process.env.PATH}` } });
}

const changedA = { 'a.js': 'export const a = 2;\n' };

test('only the files that differ from the base are mutated, and a failing mutation run fails the build', () => {
  const changed = sandbox({ mutationStatus: 1, edits: { 'src/b.js': 'export const b = 2;\n', 'README.md': 'y' } });
  assert.equal(build('true', changed).status, 1);
  assert.match(changed.args() ?? '', /--mutate src\/b\.js /);
  assert.match(changed.args() ?? '', /--before=\d{4}-\d{2}-\d{2} @stryker-mutator\/core@\d+\.\d+\.\d+ run/);
  assert.equal(build('true', sandbox({ edits: changedA })).status, 0);
});

test('the test command Stryker runs ends a hung test instead of leaving it behind', () => {
  build('true', sandbox({ edits: changedA }));
  const { commandRunner } = JSON.parse(readFileSync('/tmp/stryker.config.json', 'utf8'));
  assert.match(commandRunner.command, /--test-timeout=\d+ --test-force-exit/);
});

test('a new file counts as changed', () => {
  const added = sandbox({ edits: { 'src/new.js': 'export const n = 1;\n' } });
  build('true', added);
  assert.match(added.args() ?? '', /--mutate src\/new\.js /);
});

test('nothing runs when no source file differs, or when there is no base commit', () => {
  const same = sandbox({ mutationStatus: 1, edits: { 'README.md': 'y' } });
  assert.equal(build('true', same).status, 0);
  assert.equal(same.args(), undefined);
  const noBase = sandbox({ mutationStatus: 1, withBase: false, edits: changedA });
  assert.equal(build('true', noBase).status, 0);
  assert.equal(noBase.args(), undefined);
});

test('the base commit is gone before the build runs', () => {
  assert.equal(build(`test ! -e ${BASE_DIR}`, sandbox({ edits: changedA })).status, 0);
});

test('a repository factory/build does not skip the mutation step', () => {
  assert.equal(build('true', sandbox({ mutationStatus: 1, repoBuild: 'true', edits: changedA })).status, 1);
});

test('a failed build does not reach the mutation step', () => {
  const broken = sandbox({ edits: changedA });
  assert.notEqual(build('false', broken).status, 0);
  assert.equal(broken.args(), undefined);
});

test('the shipped command passes every changed source file in one list and leaves tests and the loader out', () => {
  const run = sandbox({ edits: { ...changedA, 'src/b.js': 'export const b = 2;\n', 'src/c.ts': 'x', 'test/a.test.js': 'x', 'src/d.spec.ts': 'x', 'server.js': 'x', 'factory/run': 'x', 'src/__tests__/e.js': 'x', 'notes.go': 'x' } });
  build('true', run);
  const args = run.args() ?? '';
  assert.equal(args.match(/--mutate/g)?.length, 1);
  const [, list] = args.match(/--mutate (\S+)/) ?? [];
  assert.deepEqual(list.split(',').sort(), ['a.js', 'src/b.js', 'src/c.ts']);
  const config = JSON.parse(readFileSync(join(run.root, 'config.json'), 'utf8'));
  assert.equal(config.thresholds.break, 60);
});

test('a factory for another language sets its own command, which gets the changed files of any kind', () => {
  const run = sandbox({ edits: { 'main.go': 'package main\n', 'pkg/util.py': 'x' } });
  const recorded = join(run.root, 'seen');
  const goCommand = `cp "$CHANGED_FILES" ${recorded}; grep -q main.go "$CHANGED_FILES" && exit 3`;
  assert.equal(build('true', run, goCommand).status, 3);
  assert.deepEqual(readFileSync(recorded, 'utf8').split('\n').filter(Boolean).sort(), ['main.go', 'pkg/util.py']);
});

test('a command with a quote in it reaches the shell intact, and no command means no step and no base comparison', () => {
  const run = sandbox({ edits: changedA });
  assert.equal(build('true', run, "test \"it's\" = \"it's\"").status, 0);
  assert.doesNotMatch(buildScript({ buildCommand: 'make' }), /CHANGED_FILES/);
});

test('a multi-line build command runs, and a failing line under set -e fails the build with or without a mutation step', () => {
  const failing = 'set -e\nfalse\ntrue\n';
  assert.equal(build('set -e\ntrue\ntrue\n', sandbox({ edits: changedA }), undefined).status, 0);
  assert.notEqual(build(failing, sandbox({ edits: changedA }), undefined).status, 0);
  const run = sandbox({ edits: changedA });
  assert.notEqual(build(failing, run).status, 0);
  assert.equal(run.args(), undefined);
});
