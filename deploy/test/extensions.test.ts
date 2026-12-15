import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { extensionManifests, loadExtension, mergeSandbox, promptsWith, sandboxEnvironment } from '../extensions.ts';

function extensionDir(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), 'extension-'));
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(join(dir, path, '..'), { recursive: true });
    writeFileSync(join(dir, path), text);
  }
  return dir;
}

const GO = loadExtension(extensionDir({
  'extension.yaml': 'name: go\nsandbox:\n  buildImage: go:1\n  buildCommand: go build ./...\n  allowedHosts: [proxy.golang.org]\n  env: {GOFLAGS: -mod=mod}\n',
  'prompts/coder.md': 'Write Go.\n',
  'manifests/cache.yaml': 'apiVersion: v1\nkind: ConfigMap\nmetadata: {name: cache, namespace: ${AGENTS_NAMESPACE}}\n---\napiVersion: v1\nkind: ConfigMap\nmetadata: {name: other, namespace: ${SANDBOX_NAMESPACE}}\n',
  'tools/lint.ts': 'export default () => ({ name: "lint" });\n',
  'tools/lint.test.ts': '',
}));
const OWN = { egress: 'cilium' as const, fetchImage: 'alpine', buildImage: 'node:24', runCommand: 'exec ./app', ttlSeconds: 60, allowedHosts: ['proxy.golang.org', 'example.org'] };

test('the factory file wins over an extension on single values, while env and allowed hosts add up', () => {
  const sandbox = mergeSandbox(OWN, [GO]);
  assert.equal(sandbox.buildImage, 'node:24');
  assert.equal(sandbox.buildCommand, 'go build ./...');
  assert.deepEqual(sandbox.allowedHosts, ['proxy.golang.org', 'example.org']);
  assert.deepEqual(sandbox.env, { GOFLAGS: '-mod=mod' });
});

test('a sandbox missing a required setting after every layer is refused', () => {
  assert.throws(() => mergeSandbox({ egress: 'open' }, [GO]), /fetchImage, runCommand, ttlSeconds/);
});

test('a sandbox without egress is accepted', () => {
  const { egress, ...withoutEgress } = OWN;
  assert.equal(mergeSandbox({ ...withoutEgress, buildCommand: 'npm test' }, []).egress, undefined);
});

test('an extension prompt is appended to its role, and a prompt for no role is refused', () => {
  assert.equal(promptsWith({ 'coder.md': 'Code.\n' }, [GO])['coder.md'], 'Code.\n\nWrite Go.\n');
  assert.throws(() => promptsWith({ 'planner.md': 'Plan.' }, [GO]), /prompts\/coder.md names no role/);
});

test('manifests get the factory namespaces, and test files are not tools', () => {
  const manifests = extensionManifests([GO], { agents: 'f', sandboxes: 'f-sandboxes' }) as { metadata: { namespace: string } }[];
  assert.deepEqual(manifests.map((manifest) => manifest.metadata.namespace), ['f', 'f-sandboxes']);
  assert.deepEqual(Object.keys(GO.tools), ['lint.ts']);
});

test('an extension needs a valid name', () => {
  assert.throws(() => loadExtension(extensionDir({ 'extension.yaml': 'name: Go_Ext\n' })), /needs a name/);
});

test('the launcher environment carries every sandbox setting that is set and leaves out the rest', () => {
  const required = { fetchImage: 'f', buildImage: 'b', buildCommand: 'npm test', runCommand: 'node server.js', ttlSeconds: 60 };
  assert.deepEqual(sandboxEnvironment(required), { TTL_SECONDS: '60', FETCH_IMAGE: 'f', BUILD_IMAGE: 'b', BUILD_COMMAND: 'npm test', RUN_COMMAND: 'node server.js' });
  const full = { ...required, runImage: 'r', browserImage: 'w', env: { A: '1' }, resources: { cpu: 2 }, buildDeadlineSeconds: 9, mutationCommand: 'cargo mutants --in-diff x' };
  assert.deepEqual(sandboxEnvironment(full), {
    TTL_SECONDS: '60', FETCH_IMAGE: 'f', BUILD_IMAGE: 'b', RUN_IMAGE: 'r', BROWSER_IMAGE: 'w', SANDBOX_ENV: '{"A":"1"}', SANDBOX_RESOURCES: '{"cpu":2}',
    BUILD_DEADLINE_SECONDS: '9', BUILD_COMMAND: 'npm test', MUTATION_COMMAND: 'cargo mutants --in-diff x', RUN_COMMAND: 'node server.js',
  });
  assert.equal('SANDBOX_ENV' in sandboxEnvironment({ ...required, env: {} }), false);
});
