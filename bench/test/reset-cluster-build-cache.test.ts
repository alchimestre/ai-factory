import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

const SCRIPT = new URL('../reset-cluster.sh', import.meta.url).pathname;
const hasBash = spawnSync('bash', ['--version']).status === 0;

const FAKE = `#!/usr/bin/env bash
echo "$*" >> "$FAKE_DIR/calls.log"
case "$*" in
  *"get pvc"*) exit "\${FAKE_PVC_EXIT:-0}" ;;
  *"get namespace"*) printf '%s' "\${FAKE_RUNTIME_CLASS:-}"; exit 0 ;;
  *"apply -f -"*|*"create -f -"*) cat > "$FAKE_DIR/job.json"; exit 0 ;;
  *"get job"*) printf '%s' "\${FAKE_JOB_STATUS:-1 }"; exit 0 ;;
esac
exit 0
`;

type Run = { status: number | null; stderr: string; calls: string[]; job: any };

function run(env: Record<string, string>): Run {
  const dir = mkdtempSync(join(tmpdir(), 'fake-kubectl-'));
  const bin = join(dir, 'kubectl');
  writeFileSync(bin, FAKE);
  chmodSync(bin, 0o755);
  const childEnv: Record<string, string | undefined> = { ...process.env };
  delete childEnv.NODE_TEST_CONTEXT;
  Object.assign(childEnv, { PATH: `${dir}:${process.env.PATH}`, FAKE_DIR: dir, POLL_INTERVAL_SECONDS: '0' }, env);
  const result = spawnSync('bash', [SCRIPT, 'ns'], { encoding: 'utf8', env: childEnv });
  const log = join(dir, 'calls.log');
  const jobFile = join(dir, 'job.json');
  return {
    status: result.status,
    stderr: result.stderr,
    calls: existsSync(log) ? readFileSync(log, 'utf8').split('\n').filter(Boolean) : [],
    job: existsSync(jobFile) ? JSON.parse(readFileSync(jobFile, 'utf8')) : undefined,
  };
}

test('build cache reset job is created after sandbox pods are deleted and exits 0', { skip: !hasBash }, () => {
  const r = run({});
  assert.equal(r.status, 0, r.stderr);
  const podsDelete = r.calls.findIndex((c) => c.includes('-n ns-sandboxes delete pods'));
  const apply = r.calls.findIndex((c) => c.includes('apply -f -'));
  assert.ok(podsDelete >= 0 && apply > podsDelete);
  assert.ok(r.calls.slice(apply).some((c) => c.includes('delete job build-cache-reset') && c.includes('--ignore-not-found')));
});

test('job manifest follows the sandbox policy', { skip: !hasBash }, () => {
  const { job } = run({});
  assert.equal(job.kind, 'Job');
  assert.equal(job.spec.backoffLimit, 0);
  assert.equal(job.spec.template.metadata.labels.phase, 'build');
  const spec = job.spec.template.spec;
  assert.equal(spec.restartPolicy, 'Never');
  assert.equal(spec.automountServiceAccountToken, false);
  assert.equal(spec.enableServiceLinks, false);
  assert.equal(spec.volumes.length, 1);
  assert.equal(spec.volumes[0].persistentVolumeClaim.claimName, 'build-cache');
  assert.equal(spec.containers.length, 1);
  const c = spec.containers[0];
  assert.equal(c.image, 'alpine:3.25');
  assert.equal(c.volumeMounts[0].mountPath, '/build-cache');
  assert.match(c.command.join(' '), /-mindepth 1 -delete/);
  assert.doesNotMatch(JSON.stringify(job), /privileged|hostNetwork|hostPID|hostIPC/);
  assert.equal('runtimeClassName' in spec, false);
});

test('runtimeClassName comes from the namespace label', { skip: !hasBash }, () => {
  const { job } = run({ FAKE_RUNTIME_CLASS: 'gvisor' });
  assert.equal(job.spec.template.spec.runtimeClassName, 'gvisor');
});

test('missing claim skips the step and exits 0', { skip: !hasBash }, () => {
  const r = run({ FAKE_PVC_EXIT: '1' });
  assert.equal(r.status, 0);
  assert.equal(r.job, undefined);
});

test('failed job exits non-zero and still deletes the job', { skip: !hasBash }, () => {
  const r = run({ FAKE_JOB_STATUS: ' 1' });
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /failed/);
  const apply = r.calls.findIndex((c) => c.includes('apply -f -'));
  assert.ok(r.calls.slice(apply).some((c) => c.includes('delete job build-cache-reset')));
});

test('timeout exits non-zero and still deletes the job', { skip: !hasBash }, () => {
  const r = run({ FAKE_JOB_STATUS: ' ', BUILD_CACHE_RESET_TIMEOUT_SECONDS: '1', POLL_INTERVAL_SECONDS: '1' });
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /timeout/);
  const apply = r.calls.findIndex((c) => c.includes('apply -f -'));
  assert.ok(r.calls.slice(apply).some((c) => c.includes('delete job build-cache-reset')));
});
