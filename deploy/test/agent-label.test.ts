import assert from 'node:assert/strict';
import { readFileSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { parse, stringify } from 'yaml';
import { agentSpecs, type FactoryConfig } from '../roles.ts';

const FACTORY = fileURLToPath(new URL('../factory.ts', import.meta.url));
const FACTORIES = new URL('../../factories/', import.meta.url);
const parsed = parse(readFileSync(new URL('example.yaml', FACTORIES), 'utf8')) as FactoryConfig & { extensions: string[] };
const EXAMPLE = { ...parsed, extensions: parsed.extensions.map((dir) => fileURLToPath(new URL(dir, FACTORIES))) };

type Document = { kind?: string; metadata?: { name: string; labels?: Record<string, string> }; spec?: { selector?: { matchLabels: Record<string, string> }; template?: { metadata: { labels: Record<string, string> } } } } | null;

const file = join(mkdtempSync(join(tmpdir(), 'factory-')), 'factory.yaml');
writeFileSync(file, stringify(EXAMPLE));
const result = spawnSync(process.execPath, [FACTORY, file], { encoding: 'utf8' });
assert.equal(result.status, 0, result.stderr);
const sets = result.stdout.split(/^---$/m).map((text) => parse(text) as Document).filter((document) => document?.kind === 'StatefulSet');
const setOf = (name: string) => sets.find((set) => set?.metadata?.name === name);

const roles = agentSpecs(EXAMPLE, { agentUrl: () => '', codeRepo: '', scenariosRepo: '', sandboxAddressPattern: '' }).map((spec) => spec.role);

test('every StatefulSet rendered from agentSpecs carries the factory.agent label on set and pod template', () => {
  assert.ok(roles.length > 0);
  for (const role of roles) {
    const set = setOf(role);
    assert.ok(set, role);
    assert.equal(set.spec?.template?.metadata.labels['factory.agent'], 'true', role);
    assert.equal(set.metadata?.labels?.['factory.agent'], 'true', role);
    assert.equal(set.spec?.template?.metadata.labels.app, role);
    assert.deepEqual(set.spec?.selector?.matchLabels, { app: role });
  }
});

test('the launcher and operator StatefulSets carry the factory.agent label on set and pod template', () => {
  for (const name of ['launcher', 'operator']) {
    const set = setOf(name);
    assert.ok(set, name);
    assert.equal(set.spec?.template?.metadata.labels['factory.agent'], 'true', name);
    assert.equal(set.metadata?.labels?.['factory.agent'], 'true', name);
    assert.equal(set.spec?.template?.metadata.labels.app, name);
    assert.deepEqual(set.spec?.selector?.matchLabels, { app: name });
  }
});

test('the git host and npm cache StatefulSets lack the factory.agent label', () => {
  for (const name of ['forgejo', 'npm-cache']) {
    const set = setOf(name);
    assert.ok(set, name);
    assert.equal(set.spec?.template?.metadata.labels['factory.agent'], undefined);
    assert.equal(set.metadata?.labels?.['factory.agent'], undefined);
  }
});
