import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildJob, deadlineReport, deadlineStop, enforceBuildDeadline } from '../sandbox.ts';
import type { DeadlineDeps, KubeObject } from '../sandbox.ts';

const NOW = Date.parse('2024-05-01T10:10:00Z');
const SECONDS = 60;
const LOG = '2024-05-01T10:08:59Z compiling\n2024-05-01T10:09:30Z still linking\n';
const pods: KubeObject[] = [{ metadata: { name: 'sb-build-pod', labels: { phase: 'build' } } }];

function job(startedSecondsAgo: number | undefined, extra: object = {}): KubeObject {
  const startTime = startedSecondsAgo === undefined ? undefined : new Date(NOW - startedSecondsAgo * 1000).toISOString();
  return { metadata: { name: 'sb-build' }, status: { active: 1, startTime, ...extra } };
}

function stub(log: string | Error = LOG) {
  const calls = { reads: [] as string[], deletes: [] as string[] };
  const deps: DeadlineDeps = {
    now: () => NOW,
    seconds: SECONDS,
    readLog: async (name) => {
      calls.reads.push(name);
      if (log instanceof Error) throw log;
      return log;
    },
    deleteJob: async (name) => void calls.deletes.push(name),
  };
  return { calls, deps };
}

test('a build past its deadline is reported like the docker backend and its job deleted once', async () => {
  const { calls, deps } = stub();
  const late = job(61);
  const report = await enforceBuildDeadline(new Map(), 'sb', late, pods, deps);
  assert.equal(report, deadlineReport({ ...deadlineStop(late, LOG, SECONDS), stopMs: NOW }));
  assert.match(report!, /still linking/);
  assert.match(report!, /the last output came 30 s before the stop/);
  assert.deepEqual(calls, { reads: ['sb-build-pod'], deletes: ['sb-build'] });
});

test('a second call returns the kept report without new cluster calls', async () => {
  const { calls, deps } = stub();
  const kept = new Map();
  const first = await enforceBuildDeadline(kept, 'sb', job(61), pods, deps);
  const second = await enforceBuildDeadline(kept, 'sb', undefined, [], deps);
  assert.equal(second, first);
  assert.equal(calls.reads.length, 1);
  assert.equal(calls.deletes.length, 1);
});

test('a failing log read still stops the build and reports the deadline with no last line', async () => {
  const { calls, deps } = stub(new Error('gone'));
  const report = await enforceBuildDeadline(new Map(), 'sb', job(61), pods, deps);
  assert.match(report!, /^Build stopped at the 60 s deadline; the last output came 61 s before the stop:\n\n/);
  assert.deepEqual(calls.deletes, ['sb-build']);
});

test('a build within its deadline or without a start time is left alone', () => {
  const { calls, deps } = stub();
  assert.equal(enforceBuildDeadline(new Map(), 'sb', job(60), pods, deps), undefined);
  assert.equal(enforceBuildDeadline(new Map(), 'sb', job(undefined), pods, deps), undefined);
  assert.deepEqual(calls, { reads: [], deletes: [] });
});

test('a job that already finished is left alone', () => {
  const { deps } = stub();
  const done = job(500, { conditions: [{ type: 'Failed', status: 'True', reason: 'DeadlineExceeded' }] });
  assert.equal(enforceBuildDeadline(new Map(), 'sb', done, pods, deps), undefined);
});

test('the build Job manifest keeps a 60 s backstop beyond the deadline', () => {
  const config = { buildDeadlineSeconds: 120, buildCommand: 'npm test' } as Parameters<typeof buildJob>[1];
  assert.equal(buildJob('sb', config).spec.activeDeadlineSeconds, 180);
});
