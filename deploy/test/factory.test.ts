import assert from 'node:assert/strict';
import { readFileSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { parse, stringify } from 'yaml';

const FACTORY = new URL('../factory.ts', import.meta.url).pathname;
const EXAMPLE = parse(readFileSync(new URL('../../factories/example.yaml', import.meta.url), 'utf8')) as { sandbox?: { egress?: string; mutationCommand?: string } };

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

test('the launcher gets MUTATION_COMMAND only when the factory sets one', () => {
  const sandbox = EXAMPLE.sandbox as { mutationCommand?: string };
  assert.ok(sandbox.mutationCommand, 'the example factory ships a mutation command');
  assert.match(render(EXAMPLE).stdout, /name: MUTATION_COMMAND/);
  const { mutationCommand, ...without } = sandbox;
  const result = render({ ...EXAMPLE, sandbox: without });
  assert.equal(result.status, 0, result.stderr);
  assert.doesNotMatch(result.stdout, /MUTATION_COMMAND/);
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
