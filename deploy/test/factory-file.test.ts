import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { parse, stringify } from 'yaml';
import { loadFactory } from '../factory-file.ts';

const FACTORY = fileURLToPath(new URL('../factory.ts', import.meta.url));
const LOCAL = fileURLToPath(new URL('../local.ts', import.meta.url));
const FACTORIES = new URL('../../factories/', import.meta.url);
const parsed = parse(readFileSync(new URL('example.yaml', FACTORIES), 'utf8')) as { name: string; extensions: string[]; providerKeys: Record<string, string> };
// Loaded from a temporary directory, so the extension paths are made absolute.
const EXAMPLE = { ...parsed, extensions: parsed.extensions.map((dir) => fileURLToPath(new URL(dir, FACTORIES))) };
const EXECUTABLE = 0o755;

function write(text: string): string {
  const dir = mkdtempSync(join(tmpdir(), 'factory-'));
  const file = join(dir, 'factory.yaml');
  writeFileSync(file, text);
  return file;
}

const fileOf = (config: object) => write(stringify(config));

// A docker that finds nothing, so down needs no Docker daemon.
function fakeDockerPath(): string {
  const dir = mkdtempSync(join(tmpdir(), 'docker-'));
  writeFileSync(join(dir, 'docker'), '#!/bin/sh\nexit 0\n');
  chmodSync(join(dir, 'docker'), EXECUTABLE);
  return dir;
}

const run = (script: string, args: string[]) => spawnSync(process.execPath, [script, ...args], { encoding: 'utf8', env: { ...process.env, PATH: `${fakeDockerPath()}:${process.env.PATH}` } });

function refusal(file: string): string {
  try {
    loadFactory(file);
  } catch (error) {
    return (error as Error).message;
  }
  return assert.fail(`${file} was accepted`);
}

const INVALID: [string, string][] = [
  ['a git key', fileOf({ ...EXAMPLE, git: 'forgejo' })],
  ['an empty provider key', fileOf({ ...EXAMPLE, providerKeys: { ...EXAMPLE.providerKeys, anthropic: '' } })],
  ['invalid YAML', write('name: [unclosed\n')],
];

for (const [name, file] of INVALID) {
  test(`loadFactory refuses ${name}`, () => {
    assert.ok(refusal(file).length > 0);
  });

  test(`local and cluster deploys refuse ${name} with the loadFactory message`, () => {
    const message = refusal(file).split('\n')[0];
    for (const result of [run(LOCAL, ['down', file]), run(FACTORY, [file])]) {
      assert.notEqual(result.status, 0);
      assert.ok(result.stderr.includes(message), result.stderr);
    }
  });
}

test('loadFactory returns the factory settings, the prompts and the extensions', () => {
  const factory = loadFactory(fileOf(EXAMPLE));
  assert.equal(factory.config.name, EXAMPLE.name);
  const extensions = factory.loadExtensions();
  assert.equal(extensions.length, EXAMPLE.extensions.length);
  const prompts = factory.prompts(extensions);
  assert.ok(Object.keys(prompts).length > 0);
  assert.ok(Object.keys(prompts).every((file) => file.endsWith('.md')));
});

test('loadFactory leaves a broken quota block and a missing extension to the commands that use them', () => {
  const factory = loadFactory(fileOf({ ...EXAMPLE, quota: { dollars: 5 }, extensions: ['/nonexistent/extension'] }));
  assert.throws(() => factory.loadExtensions());
});

test('local down and destroy run on a file with an invalid quota block and a missing extension', () => {
  const file = fileOf({ ...EXAMPLE, quota: { dollars: 5 }, extensions: ['/nonexistent/extension'] });
  for (const command of ['down', 'destroy']) {
    const result = run(LOCAL, [command, file]);
    assert.equal(result.status, 0, result.stderr);
  }
});

test('local up and run still refuse that file', () => {
  const file = fileOf({ ...EXAMPLE, quota: { dollars: 5 } });
  for (const args of [['up', file], ['run', file, 'project']]) {
    const result = run(LOCAL, args);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /quota\.dollars/);
  }
  const missing = run(LOCAL, ['up', fileOf({ ...EXAMPLE, extensions: ['/nonexistent/extension'] })]);
  assert.notEqual(missing.status, 0);
  assert.match(missing.stderr, /extension\.yaml/);
});
