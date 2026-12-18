import { test } from 'node:test';
import assert from 'node:assert/strict';
import { appService, podState, RENDERER_GRACE_MS, rendererState, runPod } from '../sandbox.ts';
import type { KubeObject, SandboxConfig } from '../sandbox.ts';

const CONFIG: SandboxConfig = {
  fetchImage: 'f', buildImage: 'b', buildCommand: 'true', runCommand: 'true', npmRegistry: 'http://registry.invalid',
  env: { npm_config_cache: '/build-cache/npm', KEEP: 'yes' },
};
type Pod = { spec: { containers: { name: string; env: { name: string; value: string }[] }[] } };

const podWith = (statuses: NonNullable<NonNullable<KubeObject['status']>['containerStatuses']>): KubeObject => ({ metadata: { name: 'sb-run' }, status: { phase: 'Running', containerStatuses: statuses } });

test('the renderer container carries only the /tmp npm cache, replacing the sandbox value', () => {
  const pod = runPod('sb', CONFIG, true) as unknown as Pod;
  const [app, render] = pod.spec.containers;
  const caches = render.env.filter((entry) => entry.name === 'npm_config_cache');
  assert.equal(caches.length, 1);
  assert.ok(caches[0].value.startsWith('/tmp/'));
  assert.equal(render.env.find((entry) => entry.name === 'KEEP')?.value, 'yes');
  assert.equal(app.env.find((entry) => entry.name === 'npm_config_cache')?.value, '/build-cache/npm');
});

test('the grace for a renderer that does not answer defaults to 90000 ms', () => {
  assert.equal(RENDERER_GRACE_MS, 90_000);
});

test('the run state follows the app container, not a renderer that is not ready', () => {
  assert.equal(podState(podWith([{ name: 'app', ready: true }, { name: 'render', ready: false }])), 'ready');
  assert.equal(podState(podWith([{ name: 'app', ready: false }, { name: 'render', ready: true }])), 'starting');
});

test('a renderer is answered when ready, failed when exited, waiting until the grace passes', () => {
  assert.equal(rendererState(podWith([{ name: 'render', ready: true }]), 0, 1, 10), 'answered');
  assert.equal(rendererState(podWith([{ name: 'render', ready: false, state: { terminated: {} } }]), undefined, 1, 10), 'failed');
  assert.equal(rendererState(podWith([{ name: 'render', ready: false }]), undefined, 1_000, 10), 'waiting');
  assert.equal(rendererState(podWith([{ name: 'render', ready: false }]), 100, 105, 10), 'waiting');
  assert.equal(rendererState(podWith([{ name: 'render', ready: false }]), 100, 110, 10), 'failed');
});

test('the service of a render sandbox keeps the app reachable while the renderer is not ready', () => {
  assert.equal(appService('sb', true).spec.publishNotReadyAddresses, true);
  assert.equal('publishNotReadyAddresses' in appService('sb').spec, false);
});
