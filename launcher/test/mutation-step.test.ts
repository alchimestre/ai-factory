import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, matchesGlob } from 'node:path';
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
  writeFileSync(join(bin, 'npx'), `#!/bin/sh\necho "$@" > ${root}/npx-args\necho "$NODE_OPTIONS" > ${root}/npx-node-options\nfor last; do :; done\ncp "$last" ${root}/config.json\nexit ${mutationStatus}\n`);
  chmodSync(join(bin, 'npx'), 0o755);
  // macOS ships no setsid; the step needs one that really starts a new session
  if (spawnSync('sh', ['-c', 'command -v setsid']).status !== 0) {
    writeFileSync(join(bin, 'setsid'), `#!/bin/sh\nexec perl -MPOSIX -e 'POSIX::setsid(); exec @ARGV or die' -- "$@"\n`);
    chmodSync(join(bin, 'setsid'), 0o755);
  }
  if (repoBuild !== undefined) writeFileSync(join(work, 'factory', 'build'), repoBuild);
  return { root, work, bin, args: () => (existsSync(join(root, 'npx-args')) ? readFileSync(join(root, 'npx-args'), 'utf8').trim() : undefined) };
}

function build(buildCommand: string, run: { work: string; bin: string }, mutationCommand: string | undefined = shipped) {
  return spawnSync('sh', ['-c', buildScript({ buildCommand, mutationCommand })], { cwd: run.work, env: { ...process.env, PATH: `${run.bin}:${process.env.PATH}` } });
}

const changedA = { 'a.js': 'export const a = 2;\n' };

const LEFTOVER_SLEEP_SECONDS = 300;
const STEP_BOUND_SECONDS = 15;
const MS_PER_SECOND = 1000;
const FAKE_EXIT_FAILURE = 3;
const passLine = 'Final mutation score of 70.00 is greater than or equal to break threshold 60';
const failLine = 'Final mutation score of 40.00 under breaking threshold 60';

// Replaces the fake npx: it prints the final report, leaves a long `sleep` behind (its pid goes to `sleep-pid`), and either hangs or exits with `exitStatus`.
function reportingFake(run: { root: string; bin: string }, scoreLine: string, exitStatus?: number) {
  const ending = exitStatus === undefined ? 'wait' : `exit ${exitStatus}`;
  const body = `#!/bin/sh\nsleep ${LEFTOVER_SLEEP_SECONDS} &\necho $! > ${run.root}/sleep-pid\nprintf '\\033[32m10:00:00 (1) INFO MutationTestExecutor\\033[39m Done in 16 seconds\\n'\necho "${scoreLine}"\n${ending}\n`;
  writeFileSync(join(run.bin, 'npx'), body);
}

function running(pid: number) {
  if (!existsSync('/proc')) {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  }
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
    return stat.slice(stat.lastIndexOf(')') + 2, stat.lastIndexOf(')') + 3) !== 'Z';
  } catch {
    return false;
  }
}

function timedStep(scoreLine: string, exitStatus?: number) {
  const run = sandbox({ edits: changedA });
  reportingFake(run, scoreLine, exitStatus);
  const started = Date.now();
  const result = spawnSync('sh', ['-c', buildScript({ buildCommand: 'true', mutationCommand: shipped })], {
    cwd: run.work,
    env: { ...process.env, PATH: `${run.bin}:${process.env.PATH}` },
    timeout: STEP_BOUND_SECONDS * MS_PER_SECOND,
  });
  const seconds = (Date.now() - started) / MS_PER_SECOND;
  const sleeper = Number(readFileSync(join(run.root, 'sleep-pid'), 'utf8'));
  return { status: result.status, seconds, sleeper };
}

test('a hanging Stryker that reached its final report ends the step with 0 when the score passes', () => {
  const step = timedStep(passLine);
  assert.equal(step.status, 0);
  assert.ok(step.seconds < STEP_BOUND_SECONDS);
  assert.equal(running(step.sleeper), false);
});

test('a hanging Stryker that reached its final report ends the step with 1 when the score breaks the threshold', () => {
  const step = timedStep(failLine);
  assert.equal(step.status, 1);
  assert.ok(step.seconds < STEP_BOUND_SECONDS);
  assert.equal(running(step.sleeper), false);
});

test('a Stryker that exits by itself decides the step status, whatever its score line says', () => {
  assert.equal(timedStep(failLine, 0).status, 0);
  assert.equal(timedStep(passLine, FAKE_EXIT_FAILURE).status, FAKE_EXIT_FAILURE);
});

test('only the files that differ from the base are mutated, and a failing mutation run fails the build', () => {
  const changed = sandbox({ mutationStatus: 1, edits: { 'src/b.js': 'export const b = 2;\n', 'README.md': 'y' } });
  assert.equal(build('true', changed).status, 1);
  assert.match(changed.args() ?? '', /--mutate src\/b\.js /);
  assert.match(changed.args() ?? '', /--before=\d{4}-\d{2}-\d{2} -p @stryker-mutator\/core@\d+\.\d+\.\d+ -p @stryker-mutator\/tap-runner@\d+\.\d+\.\d+ stryker run /);
  assert.equal(build('true', sandbox({ edits: changedA })).status, 0);
});

// The config Stryker received, and the arguments of the fake npx, for a step run with `command` and the environment changes `envChange` applied.
function stepWith(command: string, envChange: (env: NodeJS.ProcessEnv) => void = () => {}) {
  const run = sandbox({ edits: changedA });
  const env: NodeJS.ProcessEnv = { ...process.env, PATH: `${run.bin}:${process.env.PATH}` };
  envChange(env);
  const result = spawnSync('sh', ['-c', buildScript({ buildCommand: 'true', mutationCommand: command })], { cwd: run.work, env });
  assert.equal(result.status, 0);
  return { run, args: run.args() ?? '', config: JSON.parse(readFileSync(join(run.root, 'config.json'), 'utf8')) };
}

test('Stryker runs the tap runner from the pinned packages with per-test coverage and no command runner', () => {
  const { args, config } = stepWith(shipped);
  assert.match(args, /-p @stryker-mutator\/core@10\.1\.1 /);
  assert.match(args, /-p @stryker-mutator\/tap-runner@10\.1\.1 /);
  assert.match(args, /--before=2026-12-15 /);
  assert.equal(config.testRunner, 'tap');
  assert.deepEqual(config.plugins, ['@stryker-mutator/tap-runner']);
  assert.equal(config.coverageAnalysis, 'perTest');
  assert.equal(config.commandRunner, undefined);
  assert.doesNotMatch(JSON.stringify(config), /--test-timeout/);
});

test('the tap test files cover test directories and test-named files, and never node_modules', () => {
  const globs: string[] = stepWith(shipped).config.tap.testFiles;
  const included = (path: string) => globs.some((glob) => !glob.startsWith('!') && matchesGlob(path, glob)) && !globs.some((glob) => glob.startsWith('!') && matchesGlob(path, glob.slice(1)));
  for (const path of ['a.test.ts', 'b.spec.mjs', 'test/x.js', 'tests/y.cjs', '__tests__/z.ts', 'src/deep/c.test.js']) assert.equal(included(path), true, path);
  for (const path of ['node_modules/p/test/q.js', 'src/a.js', 'README.md']) assert.equal(included(path), false, path);
});

test('the heap cap and the test timeout reach the config from their named variables', () => {
  const { config } = stepWith(shipped.replace('MUTANT_HEAP_MIB=256', 'MUTANT_HEAP_MIB=512').replace('MUTANT_TEST_TIMEOUT_MS=1000', 'MUTANT_TEST_TIMEOUT_MS=2500'));
  assert.deepEqual(config.tap.nodeArgs, ['--max-old-space-size=512', '--test-force-exit', '--test-reporter=tap']);
  assert.equal(config.timeoutMS, 2500);
  const shippedConfig = stepWith(shipped).config;
  assert.deepEqual(shippedConfig.tap.nodeArgs, ['--max-old-space-size=256', '--test-force-exit', '--test-reporter=tap']);
  assert.equal(shippedConfig.timeoutMS, 1000);
});

const incrementalFile = (args: string) => args.match(/--incrementalFile (\S+)/)?.[1] ?? '';

test('the incremental file is named after the list of mutated files and sits beside the npm cache', () => {
  const cache = mkdtempSync(join(tmpdir(), 'npm-cache-'));
  const withCache = (env: NodeJS.ProcessEnv) => { env.npm_config_cache = join(cache, 'npm'); };
  const first = incrementalFile(stepWith(shipped, withCache).args);
  assert.match(first, /\/stryker-incremental\/[0-9a-f]{64}\.json$/);
  assert.equal(first, incrementalFile(stepWith(shipped, withCache).args));
  assert.equal(first.startsWith(`${cache}/stryker-incremental/`), true);
  assert.equal(existsSync(join(cache, 'stryker-incremental')), true);
  const other = sandbox({ edits: { ...changedA, 'src/b.js': 'export const b = 2;\n' } });
  const env: NodeJS.ProcessEnv = { ...process.env, PATH: `${other.bin}:${process.env.PATH}`, npm_config_cache: join(cache, 'npm') };
  spawnSync('sh', ['-c', buildScript({ buildCommand: 'true', mutationCommand: shipped })], { cwd: other.work, env });
  assert.notEqual(incrementalFile(other.args() ?? ''), first);
});

test('without an npm cache the incremental directory is created under /tmp', () => {
  const file = incrementalFile(stepWith(shipped, (env) => { delete env.npm_config_cache; }).args);
  assert.match(file, /^\/tmp\/stryker-incremental\/[0-9a-f]{64}\.json$/);
  assert.equal(existsSync('/tmp/stryker-incremental'), true);
});

test('the test timeout comes from one named variable holding 1000', () => {
  assert.equal(shipped.match(/MUTANT_TEST_TIMEOUT_MS=1000/g)?.length, 1);
  assert.equal(shipped.match(/1000/g)?.length, 1);
  assert.doesNotMatch(shipped, /3000/);
});

// What Stryker itself sees as NODE_OPTIONS, given the environment the step started with.
function strykerNodeOptions(nodeOptions?: string) {
  const { run } = stepWith(shipped, (env) => {
    delete env.NODE_OPTIONS;
    if (nodeOptions !== undefined) env.NODE_OPTIONS = nodeOptions;
  });
  return readFileSync(join(run.root, 'npx-node-options'), 'utf8').trim();
}

test('the heap cap comes from one named variable', () => {
  assert.match(shipped, /^\s*(export )?MUTANT_HEAP_MIB=256$/m);
  assert.equal(shipped.match(/max-old-space-size/g)?.length, 1);
});

test('Stryker itself runs without the heap cap', () => {
  assert.equal(strykerNodeOptions('--enable-source-maps'), '--enable-source-maps');
  assert.equal(strykerNodeOptions(), '');
});

// The --concurrency Stryker received when the cgroup file holds `content` (undefined: the file does not exist).
function concurrencyFor(content?: string) {
  const run = sandbox({ edits: changedA });
  const cpuMax = join(run.root, 'cpu.max');
  if (content !== undefined) writeFileSync(cpuMax, content);
  const env: NodeJS.ProcessEnv = { ...process.env, PATH: `${run.bin}:${process.env.PATH}`, CGROUP_CPU_MAX: cpuMax };
  const result = spawnSync('sh', ['-c', buildScript({ buildCommand: 'true', mutationCommand: shipped })], { cwd: run.work, env });
  assert.equal(result.status, 0);
  return run.args()?.match(/--concurrency (\S+) /)?.[1];
}

const hostCpus = spawnSync('nproc', { encoding: 'utf8' }).stdout.trim();

test('Stryker gets as many workers as the CPU quota allows, rounded up', () => {
  assert.equal(concurrencyFor('200000 100000\n'), '2');
  assert.equal(concurrencyFor('150000 100000\n'), '2');
  assert.equal(concurrencyFor('1000 100000\n'), '1');
});

test('Stryker gets one worker per host CPU when the quota is max or the cgroup file is missing', () => {
  assert.equal(concurrencyFor('max 100000\n'), hostCpus);
  assert.equal(concurrencyFor(), hostCpus);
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
