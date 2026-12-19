import { test } from 'node:test';
import assert from 'node:assert/strict';
import { workClaim, observe, nextAction, sandboxStatus, jobState, podState, failureLog, fetchJob, buildJob, runPod, SANDBOX_UID, dockerLimits, CACHE_DIR, BUILD_CACHE_CLAIM } from '../sandbox.ts';
import { startError } from '../sandbox.ts';
import type { KubeObject, Sandbox, SandboxConfig } from '../sandbox.ts';

const VALID_SHA = 'a'.repeat(40);
const OBSERVERS = new Set(['judge-0']);

test('startError accepts a valid body, with or without a tag', () => {
  assert.equal(startError({ sha: VALID_SHA, observer: 'judge-0' }, OBSERVERS), undefined);
  assert.equal(startError({ sha: VALID_SHA, observer: 'judge-0', tag: 'f0-login' }, OBSERVERS), undefined);
});

test('startError rejects a sha that is not a full commit id', () => {
  assert.match(startError({ sha: 'abc', observer: 'judge-0' }, OBSERVERS) ?? '', /sha must be a full 40-character commit id/);
  assert.match(startError({ observer: 'judge-0' }, OBSERVERS) ?? '', /sha must be/);
});

test('startError rejects an observer that is not allowed', () => {
  assert.equal(startError({ sha: VALID_SHA, observer: 'other' }, OBSERVERS), 'observer other is not allowed');
});

test('startError rejects an invalid tag', () => {
  assert.match(startError({ sha: VALID_SHA, observer: 'judge-0', tag: 'Bad_Tag' }, OBSERVERS) ?? '', /invalid sandbox tag/);
});

const NOW = 1_000;
const LATER = 2_000;
const live = (fields: Partial<Sandbox>) => ({ expiresAt: LATER, ...fields });
const object = (status: KubeObject['status']): KubeObject => ({ metadata: { name: 'x' }, status });

test('phases advance only after the previous one succeeded', () => {
  assert.equal(nextAction(live({}), NOW), 'fetch');
  assert.equal(nextAction(live({ fetch: 'running' }), NOW), null);
  assert.equal(nextAction(live({ fetch: 'failed' }), NOW), null);
  assert.equal(nextAction(live({ fetch: 'succeeded' }), NOW), 'build');
  assert.equal(nextAction(live({ fetch: 'succeeded', build: 'failed' }), NOW), null);
  assert.equal(nextAction(live({ fetch: 'succeeded', build: 'succeeded' }), NOW), 'run');
  assert.equal(nextAction(live({ fetch: 'succeeded', build: 'succeeded', run: 'ready' }), NOW), null);
});

test('expired or deleting sandboxes are destroyed whatever their phase', () => {
  assert.equal(nextAction({ expiresAt: NOW, fetch: 'running' }, NOW), 'destroy');
  assert.equal(nextAction(live({ deleting: true }), NOW), 'destroy');
});

test('status reports failure from any phase and readiness from the run pod', () => {
  assert.equal(sandboxStatus({ fetch: 'succeeded', build: 'failed' }), 'failed');
  assert.equal(sandboxStatus({ fetch: 'succeeded', build: 'succeeded', run: 'failed' }), 'failed');
  assert.equal(sandboxStatus({ fetch: 'succeeded', build: 'succeeded', run: 'starting' }), 'starting');
  assert.equal(sandboxStatus({ fetch: 'succeeded', build: 'succeeded', run: 'ready' }), 'ready');
  assert.equal(sandboxStatus({ fetch: 'running' }), 'fetching');
});

test('job and pod states read Kubernetes conditions', () => {
  assert.equal(jobState(object({ conditions: [{ type: 'Complete', status: 'True' }] })), 'succeeded');
  assert.equal(jobState(object({ conditions: [{ type: 'Failed', status: 'True' }] })), 'failed');
  assert.equal(jobState(object({})), 'running');
  assert.equal(podState(object({ phase: 'Running', conditions: [{ type: 'Ready', status: 'True' }] })), 'ready');
});

test('a run phase that exits cleanly means the repository builds but serves nothing', () => {
  assert.equal(podState(object({ phase: 'Succeeded' })), 'none');
  assert.equal(podState(object({ phase: 'Failed' })), 'failed');
  assert.equal(sandboxStatus({ fetch: 'succeeded', build: 'succeeded', run: 'none' }), 'built');
});

test('a failed phase is reported with its log', () => {
  assert.equal(sandboxStatus({ fetch: 'succeeded', build: 'failed' }), 'failed');
  const terminated = (message: string) => ({ state: { terminated: { message } } });
  const build: KubeObject = { metadata: { name: 'b', labels: { phase: 'build' } }, status: { containerStatuses: [terminated('not ok 1 - greet')] } };
  const run: KubeObject = { metadata: { name: 'r', labels: { phase: 'run' } }, status: { containerStatuses: [terminated('Error: Cannot find module')] } };
  assert.equal(failureLog([build, run], { build: 'failed' }), 'not ok 1 - greet');
  assert.equal(failureLog([build, run], { build: 'succeeded', run: 'failed' }), 'Error: Cannot find module');
  assert.equal(failureLog([build, run], { build: 'succeeded', run: 'ready' }), undefined);
});

test('a killed build without a termination message is reported with its reason and exit code', () => {
  const build: KubeObject = { metadata: { name: 'b', labels: { phase: 'build' } }, status: { containerStatuses: [{ state: { terminated: { reason: 'OOMKilled', exitCode: 137 } } }] } };
  assert.equal(failureLog([build], { build: 'failed' }), 'build container ended: OOMKilled, exit code 137 (no output was kept)');
  assert.equal(failureLog([build], { build: 'succeeded' }), undefined);
});

const SANDBOX_CONFIG: SandboxConfig = {
  fetchImage: 'alpine:3.22',
  buildImage: 'example.invalid/build:1',
  buildCommand: 'make',
  runCommand: 'exec ./app',
  npmRegistry: 'https://registry.example.invalid/',
};
type PodManifest = { spec: { securityContext?: { runAsUser?: number }; template?: { spec: { securityContext?: { runAsUser?: number } } } } };

test('fetch, build and run pods share one uid, so files fetch extracts stay writable by the build', () => {
  const manifests = [fetchJob({ id: 'sb', sha: 'a'.repeat(40) }, SANDBOX_CONFIG, archiveAt), buildJob('sb', SANDBOX_CONFIG), runPod('sb', SANDBOX_CONFIG)] as PodManifest[];
  for (const manifest of manifests) assert.equal((manifest.spec.template?.spec ?? manifest.spec).securityContext?.runAsUser, SANDBOX_UID);
});

type Container = { image: string; env: { name: string; value: string }[]; resources: object; volumeMounts: { name: string; mountPath: string }[] };
const containerOf = (manifest: object) => {
  const { spec } = manifest as { spec: { containers?: Container[]; template?: { spec: { containers: Container[] } } } };
  return (spec.template?.spec ?? spec).containers?.[0] as Container;
};

test('an extension\'s env, run image and resources reach the sandbox, and cannot replace the factory\'s own variables', () => {
  const resources = { limits: { memory: '4Gi' } };
  const config = { ...SANDBOX_CONFIG, runImage: 'example.invalid/run:1', resources, env: { GOFLAGS: '-mod=mod', PORT: '1' } };
  const build = containerOf(buildJob('sb', config));
  const run = containerOf(runPod('sb', config));
  assert.equal(run.image, 'example.invalid/run:1');
  assert.equal(build.image, 'example.invalid/build:1');
  assert.deepEqual(run.resources, resources);
  assert.equal(build.env.find((entry) => entry.name === 'GOFLAGS')?.value, '-mod=mod');
  assert.equal(run.env.findLast((entry) => entry.name === 'PORT')?.value, '8080');
  assert.equal(containerOf(runPod('sb', SANDBOX_CONFIG)).image, 'example.invalid/build:1');
});

test('sandbox env can name the factory\'s npm cache and the build cache; only build pods get and mount the build cache, and nothing npm is set unasked', () => {
  const config = { ...SANDBOX_CONFIG, env: { npm_config_registry: '${NPM_REGISTRY}', npm_config_cache: '${BUILD_CACHE}/npm', SHELL_TEXT: '${HOME}/x' } };
  const job = buildJob('sb', config);
  const env = containerOf(job).env;
  assert.equal(env.find((entry) => entry.name === 'npm_config_registry')?.value, 'https://registry.example.invalid/');
  assert.equal(env.find((entry) => entry.name === 'npm_config_cache')?.value, `${CACHE_DIR}/npm`);
  const volumes = job.spec.template.spec.volumes as { name: string; persistentVolumeClaim?: { claimName: string } }[];
  const cache = volumes.find((volume) => volume.persistentVolumeClaim?.claimName === BUILD_CACHE_CLAIM);
  assert.ok(containerOf(job).volumeMounts.some((mount) => mount.name === cache?.name && mount.mountPath === CACHE_DIR));
  assert.equal(containerOf(runPod('sb', config)).env.some((entry) => entry.name === 'npm_config_cache'), false);
  assert.equal(env.find((entry) => entry.name === 'SHELL_TEXT')?.value, '${HOME}/x');
  assert.equal(containerOf(buildJob('sb', SANDBOX_CONFIG)).env.some((entry) => entry.name.startsWith('npm_')), false);
});

test('local sandboxes take the pod limits in Docker units, and the pod defaults when unset', () => {
  assert.deepEqual(dockerLimits({ limits: { cpu: '500m', memory: '512Mi' } }), ['--cpus', '0.5', '--memory', '512m']);
  assert.deepEqual(dockerLimits({ limits: { cpu: '4', memory: '8Gi' } }), ['--cpus', '4', '--memory', '8g']);
  assert.deepEqual(dockerLimits({}), ['--cpus', '2', '--memory', '2g']);
});

const archiveAt = (sha: string) => `https://example.invalid/${sha}.tgz`;

test('a base commit is kept on the claim and read back, and the fetch job extracts it only when there is one', () => {
  const base = 'b'.repeat(40);
  const claim = workClaim('sb', 'a'.repeat(40), 'obs', 1, base);
  assert.equal(observe(claim, new Map(), new Map()).base, base);
  assert.equal(observe(workClaim('sb', 'a'.repeat(40), 'obs', 1), new Map(), new Map()).base, undefined);
  const envNames = (job: object) => (job as { spec: { template: { spec: { containers: { env: { name: string }[] }[] } } } }).spec.template.spec.containers[0].env.map((entry) => entry.name);
  const sandbox = { id: 'sb', sha: 'a'.repeat(40), base };
  const mutating = { ...SANDBOX_CONFIG, mutationCommand: 'true' };
  assert.deepEqual(envNames(fetchJob(sandbox, mutating, archiveAt)), ['ARCHIVE_URL', 'BASE_URL']);
  assert.deepEqual(envNames(fetchJob({ ...sandbox, base: undefined }, mutating, archiveAt)), ['ARCHIVE_URL']);
  assert.deepEqual(envNames(fetchJob(sandbox, SANDBOX_CONFIG, archiveAt)), ['ARCHIVE_URL']);
  const values = (job: object) => Object.fromEntries((job as { spec: { template: { spec: { containers: { env: { name: string; value: string }[] }[] } } } }).spec.template.spec.containers[0].env.map((entry) => [entry.name, entry.value]));
  assert.deepEqual(values(fetchJob(sandbox, mutating, archiveAt)), { ARCHIVE_URL: archiveAt('a'.repeat(40)), BASE_URL: archiveAt(base) });
  assert.match(startError({ sha: 'a'.repeat(40), observer: 'obs', base: 'zz' }, new Set(['obs'])) ?? '', /base must be/);
});
