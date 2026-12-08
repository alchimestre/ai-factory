import { test } from 'node:test';
import assert from 'node:assert/strict';
import { nextAction, sandboxStatus, jobState, podState, buildLog } from './sandbox.ts';
import type { KubeObject, Sandbox } from './sandbox.ts';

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

test('a failed build is reported as failed, with its log', () => {
  assert.equal(sandboxStatus({ fetch: 'succeeded', build: 'failed' }), 'failed');
  const terminated = { state: { terminated: { message: 'not ok 1 - greet' } } };
  const build: KubeObject = { metadata: { name: 'b', labels: { phase: 'build' } }, status: { containerStatuses: [terminated] } };
  const fetch: KubeObject = { metadata: { name: 'f', labels: { phase: 'fetch' } }, status: { containerStatuses: [terminated] } };
  assert.equal(buildLog([fetch, build]), 'not ok 1 - greet');
  assert.equal(buildLog([fetch]), undefined);
});
