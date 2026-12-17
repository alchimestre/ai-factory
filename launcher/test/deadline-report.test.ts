import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import type { spawn } from 'node:child_process';

Object.assign(process.env, {
  FACTORY_NAME: 't',
  ORCHESTRATOR: 'orchestrator',
  OBSERVERS: 'obs',
  CODE_REPO_DIR: '/nonexistent',
  FETCH_IMAGE: 'fetch',
  BUILD_IMAGE: 'build',
  BUILD_COMMAND: 'true',
  RUN_COMMAND: 'true',
});
const { sandboxes, start, runDocker } = (await import('../docker.ts')).testing;
const { deadlineReport, deadlineStop, failureLog, timedLines } = await import('../sandbox.ts');

type Exit = { code: number; output: string };
const FIRST_LINE = /^Build stopped at the \d+ s deadline; the last output came \d+ s before the stop:$/;

function fakeChild() {
  return Object.assign(new EventEmitter(), { stdout: new PassThrough(), stderr: new PassThrough(), stdin: null, kill: () => true });
}

test('docker: a build removed by its own deadline timer is flagged with timed lines, and the last line is 5 s old at the stop', async () => {
  let t = 10_000;
  const build = fakeChild();
  const calls: string[][] = [];
  const spawnFn = ((_: string, args: string[]) => {
    calls.push(args);
    if (args[0] !== 'rm') return build;
    const removal = fakeChild();
    setImmediate(() => {
      build.stdout.end();
      build.emit('close', 137);
      removal.emit('close', 0);
    });
    return removal;
  }) as unknown as typeof spawn;
  const result = runDocker(['run', 'x'], { deadlineSeconds: 0.05, container: 'c' }, spawnFn, () => t);
  build.stdout.write('step 1\nstep 2\n');
  await new Promise((resolve) => setImmediate(resolve));
  t = 15_000;
  const exit = (await result) as Exit & { deadline?: boolean; startMs: number; stopMs: number; lines: { at: number; line: string }[] };
  assert.deepEqual(calls.at(-1), ['rm', '--force', 'c']);
  assert.equal(exit.deadline, true);
  assert.deepEqual(exit.lines, [{ at: 10_000, line: 'step 1' }, { at: 10_000, line: 'step 2' }]);
  const report = deadlineReport({ seconds: 0.05, startMs: exit.startMs, stopMs: exit.stopMs, lines: exit.lines, tail: exit.output }).split('\n');
  assert.match(report[0], FIRST_LINE);
  assert.equal(report[0], 'Build stopped at the 0 s deadline; the last output came 5 s before the stop:');
  assert.equal(report[1], 'step 2');
});

test('docker: a container that exits non-zero on its own is not a deadline stop', async () => {
  const build = fakeChild();
  const spawnFn = (() => build) as unknown as typeof spawn;
  const result = runDocker(['run', 'x'], { deadlineSeconds: 60, container: 'c' }, spawnFn);
  build.stdout.write('boom\n');
  setImmediate(() => build.emit('close', 2));
  const exit = await result;
  assert.equal((exit as { deadline?: boolean }).deadline, undefined);
  assert.equal(exit.code, 2);
});

test('docker: the sandbox failure log of a deadline stop starts with the deadline line, the last line and the tail', async () => {
  const stopped = { code: 137, output: 'a\nlast', deadline: true, startMs: 0, stopMs: 7_000, lines: [{ at: 2_000, line: 'last' }] };
  const deps = {
    docker: async (args: string[]): Promise<Exit> => (args.includes('sh') && args.some((a) => a.endsWith('-build')) ? stopped : { code: 0, output: '' }),
    archive: () => ({ stdout: null, exit: Promise.resolve({ code: 0, output: '' }) }),
  };
  const [, body] = start('d'.repeat(40), 'obs', deps);
  const id = (body as { id: string }).id;
  for (let i = 0; i < 1_000 && !sandboxes.get(id)?.failureLog; i++) await new Promise((resolve) => setImmediate(resolve));
  assert.equal(sandboxes.get(id)?.failureLog, 'Build stopped at the 1800 s deadline; the last output came 5 s before the stop:\nlast\na\nlast');
});

test('docker: a build that fails by exit code keeps its plain log tail', async () => {
  const deps = {
    docker: async (args: string[]): Promise<Exit> => (args.some((a) => a.endsWith('-build')) ? { code: 1, output: 'not ok' } : { code: 0, output: '' }),
    archive: () => ({ stdout: null, exit: Promise.resolve({ code: 0, output: '' }) }),
  };
  const [, body] = start('e'.repeat(40), 'obs', deps);
  const id = (body as { id: string }).id;
  for (let i = 0; i < 1_000 && !sandboxes.get(id)?.failureLog; i++) await new Promise((resolve) => setImmediate(resolve));
  assert.equal(sandboxes.get(id)?.failureLog, 'not ok');
});

test('deadline report measures from the build start when there was no output, and line 2 is empty', () => {
  const report = deadlineReport({ seconds: 1800, startMs: 1_000, stopMs: 4_999, lines: [], tail: '' }).split('\n');
  assert.equal(report[0], 'Build stopped at the 1800 s deadline; the last output came 3 s before the stop:');
  assert.equal(report[1], '');
});

const buildPod = { metadata: { name: 'p', labels: { phase: 'build' } } };
const stoppedJob = {
  metadata: { name: 'sb-build' },
  status: {
    startTime: '2024-05-01T10:00:00Z',
    conditions: [{ type: 'Failed', status: 'True', reason: 'DeadlineExceeded', lastTransitionTime: '2024-05-01T10:30:00Z' }],
  },
};

test('kubernetes: a DeadlineExceeded job reports the deadline, the last line and the pod log tail without a termination message', () => {
  const podLog = '2024-05-01T10:00:01.123456789Z compiling\n2024-05-01T10:29:55.000000000Z linking\n';
  const stop = deadlineStop(stoppedJob, podLog, 1800);
  const text = failureLog([buildPod], { fetch: 'succeeded', build: 'failed' }, stop) ?? '';
  assert.equal(text, 'Build stopped at the 1800 s deadline; the last output came 5 s before the stop:\nlinking\ncompiling\nlinking');
});

test('kubernetes: timed lines skip lines without a timestamp', () => {
  assert.deepEqual(timedLines('junk\n2024-05-01T10:00:01Z ok\n'), [{ at: Date.parse('2024-05-01T10:00:01.000Z'), line: 'ok' }]);
});

test('kubernetes: without a deadline stop the termination message is still the failure log', () => {
  const pod = { metadata: { name: 'p', labels: { phase: 'build' } }, status: { containerStatuses: [{ state: { terminated: { message: 'not ok 1' } } }] } };
  assert.equal(failureLog([pod], { build: 'failed' }), 'not ok 1');
});
