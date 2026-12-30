import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { parse, stringify } from 'yaml';
import { agentSpecs, type FactoryConfig } from '../roles.ts';

const FACTORY = fileURLToPath(new URL('../factory.ts', import.meta.url));
const LOCAL = fileURLToPath(new URL('../local.ts', import.meta.url));
const FACTORIES = new URL('../../factories/', import.meta.url);
const parsed = parse(readFileSync(new URL('example.yaml', FACTORIES), 'utf8')) as { extensions: string[] };
// Rendered from a temporary directory, so the extension paths are made absolute.
const EXAMPLE = { ...parsed, extensions: parsed.extensions.map((dir) => fileURLToPath(new URL(dir, FACTORIES))) };
const QUOTA = { windowHours: 5, usd: 40, providers: { 'opencode-go': { usd: 30 }, typesafe: { tokens: 2_000_000, windowHours: 1 } } };

function fileOf(config: object): string {
  const file = join(mkdtempSync(join(tmpdir(), 'factory-')), 'factory.yaml');
  writeFileSync(file, stringify(config));
  return file;
}

const render = (config: object) => spawnSync(process.execPath, [FACTORY, fileOf(config)], { encoding: 'utf8' });
const up = (config: object) => spawnSync(process.execPath, [LOCAL, 'up', fileOf(config)], { encoding: 'utf8' });

const REFUSED: [string, object, RegExp][] = [
  ['an unknown provider', { providers: { unknown: { usd: 1 } } }, /quota\.providers\.unknown/],
  ['a zero limit', { usd: 0 }, /quota\.usd/],
  ['a negative provider limit', { providers: { 'opencode-go': { tokens: -1 } } }, /quota\.providers\.opencode-go\.tokens/],
  ['an unknown key', { dollars: 5 }, /quota\.dollars/],
];

for (const [name, quota, message] of REFUSED) {
  test(`the Kubernetes path refuses ${name}, naming the key`, () => {
    const result = render({ ...EXAMPLE, quota });
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, message);
  });

  test(`local up refuses ${name}, naming the key`, () => {
    const result = up({ ...EXAMPLE, quota });
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, message);
  });
}

test('a valid quota block reaches the orchestrator as QUOTA on the Kubernetes path, and only there', () => {
  const result = render({ ...EXAMPLE, quota: QUOTA });
  assert.equal(result.status, 0, result.stderr);
  const sets = result.stdout.split(/^---$/m).map((text) => parse(text) as { kind?: string; metadata?: { name: string }; spec?: { template: { spec: { containers: { env: { name: string; value?: string }[] }[] } } } } | null);
  const envOf = (name: string) => sets.find((set) => set?.kind === 'StatefulSet' && set.metadata?.name === name)?.spec?.template.spec.containers[0].env ?? [];
  assert.deepEqual(JSON.parse(envOf('orchestrator').find((entry) => entry.name === 'QUOTA')?.value ?? 'null'), QUOTA);
  assert.equal(envOf('planner').some((entry) => entry.name === 'QUOTA'), false);
});

test('without a quota block there is no QUOTA', () => {
  const result = render(EXAMPLE);
  assert.equal(result.status, 0, result.stderr);
  assert.doesNotMatch(result.stdout, /name: QUOTA/);
});

test('agentSpecs, which both bindings use, gives the orchestrator QUOTA holding the block', () => {
  const model = 'opencode-go/deepseek-v4.1-flash:high';
  const config: FactoryConfig = {
    name: 'f',
    image: 'img',
    providerKeys: { 'opencode-go': 'OPENCODE_API_KEY', typesafe: 'TYPESAFE_API_KEY' },
    sandbox: {},
    quota: QUOTA,
    roles: { orchestrator: { model }, planner: { model }, coder: { model }, reviewer: { model }, judge: { model } },
  };
  const specs = agentSpecs(config, { agentUrl: () => '', codeRepo: '', scenariosRepo: '', sandboxAddressPattern: '' });
  const quota = specs.find((spec) => spec.role === 'orchestrator')?.env.find((entry) => entry.name === 'QUOTA');
  assert.deepEqual(JSON.parse((quota as { value: string }).value), QUOTA);
});
