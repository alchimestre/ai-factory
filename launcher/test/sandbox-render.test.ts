import { test } from 'node:test';
import assert from 'node:assert/strict';
import { appService, APP_PORT, observe, RENDER_LABEL, RENDER_PORT, runPod, workClaim } from '../sandbox.ts';
import type { SandboxConfig } from '../sandbox.ts';
import { browserCommand, DEFAULT_BROWSER_IMAGE } from '../inspection.ts';
import { RENDER_SCRIPT } from '../renderer.ts';

const CONFIG: SandboxConfig = { fetchImage: 'f', buildImage: 'example.invalid/build:1', buildCommand: 'true', runCommand: 'true', npmRegistry: 'http://registry.invalid' };
type Container = { name: string; image: string; command: string[]; env: { name: string; value: string }[]; readinessProbe: { tcpSocket: { port: number } } };
type Pod = { metadata: { labels: Record<string, string> }; spec: { containers: Container[] } };

test('a pod without render has the one app container and no render label', () => {
  const pod = runPod('sb', CONFIG) as unknown as Pod;
  assert.deepEqual(pod.spec.containers.map((container) => container.name), ['app']);
  assert.equal(RENDER_LABEL in pod.metadata.labels, false);
  assert.deepEqual(appService('sb').spec.ports, [{ port: APP_PORT }]);
});

test('a pod with render adds a renderer container in the browser image, ready when its port answers', () => {
  const pod = runPod('sb', CONFIG, true) as unknown as Pod;
  const [app, render] = pod.spec.containers;
  assert.equal(app.name, 'app');
  assert.equal(render.image, DEFAULT_BROWSER_IMAGE);
  assert.deepEqual(render.command, ['sh', '-c', browserCommand(DEFAULT_BROWSER_IMAGE)]);
  assert.deepEqual(render.readinessProbe, { tcpSocket: { port: RENDER_PORT } });
  assert.equal(render.env.find((entry) => entry.name === 'INSPECT_SCRIPT')?.value, RENDER_SCRIPT);
  assert.equal(pod.metadata.labels[RENDER_LABEL], 'true');
});

test('the renderer uses the configured browser image', () => {
  const pod = runPod('sb', { ...CONFIG, browserImage: 'example.invalid/browser:v1.2.3-x' }, true) as unknown as Pod;
  assert.equal(pod.spec.containers[1].image, 'example.invalid/browser:v1.2.3-x');
  assert.match(pod.spec.containers[1].command[2], /playwright@1\.2\.3/);
});

test('the service of a render sandbox exposes both ports', () => {
  assert.deepEqual(appService('sb', true).spec.ports.map((entry) => entry.port), [APP_PORT, RENDER_PORT]);
});

test('a claim remembers that render was asked for', () => {
  const claim = workClaim('sb', 'a'.repeat(40), 'obs', 1, undefined, true);
  assert.equal(observe(claim, new Map(), new Map()).render, true);
  assert.equal(observe(workClaim('sb', 'a'.repeat(40), 'obs', 1), new Map(), new Map()).render, undefined);
});
