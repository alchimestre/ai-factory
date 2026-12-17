import assert from 'node:assert/strict';
import { readFileSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { parse, stringify } from 'yaml';

const FACTORY = new URL('../factory.ts', import.meta.url).pathname;
const FACTORIES = new URL('../../factories/', import.meta.url);
const parsed = parse(readFileSync(new URL('example.yaml', FACTORIES), 'utf8')) as { sandbox?: { egress?: string; mutationCommand?: string }; extensions: string[] };
// Rendered from a temporary directory, so the extension paths are made absolute.
const EXAMPLE = { ...parsed, extensions: parsed.extensions.map((dir) => fileURLToPath(new URL(dir, FACTORIES))) };

function render(config: object) {
  const file = join(mkdtempSync(join(tmpdir(), 'factory-')), 'factory.yaml');
  writeFileSync(file, stringify(config));
  return spawnSync(process.execPath, [FACTORY, file], { encoding: 'utf8' });
}

test('rendering without sandbox.egress fails naming it', () => {
  const { egress, ...sandbox } = EXAMPLE.sandbox ?? {};
  const result = render({ ...EXAMPLE, sandbox });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /sandbox\.egress/);
});

test('rendering without a sandbox fails naming sandbox.egress', () => {
  const { sandbox, ...rest } = EXAMPLE;
  const result = render(rest);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /sandbox\.egress/);
});

test('rendering with sandbox.egress produces the manifests', () => {
  const result = render(EXAMPLE);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /kind: NetworkPolicy/);
});

test('the launcher gets the node extension\'s MUTATION_COMMAND unless the factory empties it', () => {
  assert.match(render(EXAMPLE).stdout, /name: MUTATION_COMMAND/);
  const result = render({ ...EXAMPLE, sandbox: { ...EXAMPLE.sandbox, mutationCommand: '' } });
  assert.equal(result.status, 0, result.stderr);
  assert.doesNotMatch(result.stdout, /MUTATION_COMMAND/);
});

test('a factory without a language extension or its own build settings is refused', () => {
  const result = render({ ...EXAMPLE, extensions: [] });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /sandbox needs buildImage, buildCommand, runCommand/);
});

type Container = { name: string; image: string; command?: string[]; env?: { name: string; value: string }[]; volumeMounts: { name: string; mountPath: string }[] };

function gitHostSet(config: object) {
  const result = render(config);
  assert.equal(result.status, 0, result.stderr);
  const documents = result.stdout.split(/^---$/m).map((text) => parse(text) as { kind?: string; metadata?: { name: string }; spec: { template: { spec: { containers: Container[]; volumes: { name: string }[] } } } } | null);
  const set = documents.find((document) => document?.kind === 'StatefulSet' && document.metadata?.name === 'forgejo');
  assert.ok(set);
  return { set, stdout: result.stdout };
}

test('git: bare runs the bare git host in the forgejo container beside the unchanged proxy', () => {
  const { set } = gitHostSet({ ...EXAMPLE, git: 'bare' });
  const [host, proxy] = set.spec.template.spec.containers;
  assert.equal(host.name, 'forgejo');
  assert.equal(host.image, (EXAMPLE as unknown as { image: string }).image);
  assert.deepEqual(host.command, ['node', 'deploy/git-host.ts']);
  assert.deepEqual(host.env, [{ name: 'GIT_DATA', value: '/data/git' }]);
  assert.deepEqual(host.volumeMounts, [{ name: 'data', mountPath: '/data' }]);
  assert.equal(proxy.name, 'proxy');
  assert.deepEqual(proxy.volumeMounts.map((mount) => mount.name), ['proxy-config', 'tls']);
  assert.deepEqual(set.spec.template.spec.volumes.map((volume) => volume.name), ['proxy-config', 'tls']);
});

test('git: forgejo renders the same manifests as no git key', () => {
  const absent = render(EXAMPLE);
  assert.equal(absent.status, 0, absent.stderr);
  assert.equal(render({ ...EXAMPLE, git: 'forgejo' }).stdout, absent.stdout);
  assert.match(absent.stdout, /codeberg\.org\/forgejo\/forgejo/);
});

test('git: gitea is refused naming the key and the allowed values', () => {
  const result = render({ ...EXAMPLE, git: 'gitea' });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /git must be forgejo or bare/);
});

test('architecture.svg renders with rsvg-convert when it is installed', () => {
  const probe = spawnSync('rsvg-convert', ['--version']);
  if (probe.error) return;
  const out = join(mkdtempSync(join(tmpdir(), 'svg-')), 'architecture.png');
  const result = spawnSync('rsvg-convert', [fileURLToPath(new URL('../../architecture.svg', import.meta.url)), '-o', out]);
  assert.equal(result.status, 0, String(result.stderr));
});

test('the npm cache admits the sandbox pods that install packages: builds and browser inspections', () => {
  const result = render(EXAMPLE);
  assert.equal(result.status, 0, result.stderr);
  const policies = result.stdout.split(/^---$/m).map((text) => parse(text) as { kind?: string; metadata?: { name: string }; spec: { ingress: { from: { podSelector: { matchExpressions: { key: string; values: string[] }[] } }[] }[] } } | null);
  const cache = policies.find((document) => document?.kind === 'NetworkPolicy' && document.metadata?.name === 'npm-cache');
  const [phase] = cache?.spec.ingress[0].from[0].podSelector.matchExpressions ?? [];
  assert.equal(phase?.key, 'phase');
  assert.deepEqual([...phase.values].sort(), ['build', 'inspect']);
});
