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

test('the npm cache admits the sandbox pods that install packages: builds and browser inspections', () => {
  const result = render(EXAMPLE);
  assert.equal(result.status, 0, result.stderr);
  const policies = result.stdout.split(/^---$/m).map((text) => parse(text) as { kind?: string; metadata?: { name: string }; spec: { ingress: { from: { podSelector: { matchExpressions: { key: string; values: string[] }[] } }[] }[] } } | null);
  const cache = policies.find((document) => document?.kind === 'NetworkPolicy' && document.metadata?.name === 'npm-cache');
  const [phase] = cache?.spec.ingress[0].from[0].podSelector.matchExpressions ?? [];
  assert.equal(phase?.key, 'phase');
  assert.deepEqual([...phase.values].sort(), ['build', 'inspect']);
});
