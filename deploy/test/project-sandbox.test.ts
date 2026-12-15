import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { loadOverrides, mergeOverrides, parseProjectSandbox, readProjectSandbox, removeOverrides, withProjectSandbox, writeOverrides } from '../project-sandbox.ts';

const temp = () => mkdtempSync(join(tmpdir(), 'project-sandbox-'));

function layout(sandboxJson?: string) {
  const dir = temp();
  const sandboxFile = join(dir, 'sandbox.json');
  if (sandboxJson !== undefined) writeFileSync(sandboxFile, sandboxJson);
  return { sandboxFile, overridesFile: join(dir, 'home', 'project-sandbox.json') };
}

test('the overrides file holds the project overrides while the run is in progress and is gone after', async () => {
  const { sandboxFile, overridesFile } = layout('{"buildImage":"img","runCommand":"go"}');
  let during: unknown;
  const result = await withProjectSandbox(sandboxFile, overridesFile, async () => {
    during = JSON.parse(readFileSync(overridesFile, 'utf8'));
    return 7;
  });
  assert.equal(result, 7);
  assert.deepEqual(during, { buildImage: 'img', runCommand: 'go' });
  assert.equal(existsSync(overridesFile), false);
});

test('the overrides file is gone after a failed run and the run error reaches the caller', async () => {
  const { sandboxFile, overridesFile } = layout('{}');
  const failure = new Error('run failed');
  await assert.rejects(withProjectSandbox(sandboxFile, overridesFile, async () => { throw failure; }), (error) => error === failure);
  assert.equal(existsSync(overridesFile), false);
});

test('a removal failure does not replace the run error', async () => {
  const { sandboxFile, overridesFile } = layout('{}');
  const failure = new Error('run failed');
  await assert.rejects(withProjectSandbox(sandboxFile, overridesFile, async () => {
    // Replace the file by a non-empty directory, which rmSync cannot remove.
    rmSync(overridesFile);
    mkdirSync(join(overridesFile, 'inner'), { recursive: true });
    throw failure;
  }), (error) => error === failure);
});

test('an invalid sandbox.json fails before the work starts and writes no overrides file', async () => {
  for (const text of ['{"foo":"x"}', '{"buildCommand":3}', '{', 'null', '[]']) {
    const { sandboxFile, overridesFile } = layout(text);
    let started = false;
    await assert.rejects(withProjectSandbox(sandboxFile, overridesFile, async () => { started = true; }), /foo|buildCommand|sandbox\.json/);
    assert.equal(started, false);
    assert.equal(existsSync(overridesFile), false);
  }
});

test('a stale overrides file is removed when the project has no sandbox.json', async () => {
  const { sandboxFile, overridesFile } = layout();
  mkdirSync(dirname(overridesFile), { recursive: true });
  writeFileSync(overridesFile, '{"buildImage":"stale"}');
  let during = true;
  await withProjectSandbox(sandboxFile, overridesFile, async () => { during = existsSync(overridesFile); });
  assert.equal(during, false);
});

test('an empty object is valid and overrides nothing', () => {
  assert.deepEqual(parseProjectSandbox('{}'), {});
});

test('an unknown key is named in the error', () => {
  assert.throws(() => parseProjectSandbox('{"foo":"x"}'), /foo/);
});

test('a non-string value is named in the error', () => {
  assert.throws(() => parseProjectSandbox('{"buildCommand":3}'), /buildCommand/);
});

test('malformed JSON, null and arrays fail naming sandbox.json', () => {
  for (const text of ['{', 'null', '[]', '"x"']) assert.throws(() => parseProjectSandbox(text), /sandbox\.json/);
});

test('a missing sandbox.json reads as undefined', () => {
  assert.equal(readProjectSandbox(join(temp(), 'sandbox.json')), undefined);
});

test('an unreadable sandbox.json names sandbox.json', () => {
  assert.throws(() => readProjectSandbox(temp()), /sandbox\.json/);
});

test('overrides are written as JSON and removed, twice without error', () => {
  const file = join(temp(), 'sub', 'project-sandbox.json');
  writeOverrides(file, { buildImage: 'img' });
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), { buildImage: 'img' });
  removeOverrides(file);
  removeOverrides(file);
  assert.equal(existsSync(file), false);
});

test('writing no overrides removes a stale file', () => {
  const file = join(temp(), 'project-sandbox.json');
  writeFileSync(file, '{}');
  writeOverrides(file, undefined);
  assert.equal(existsSync(file), false);
});

test('the launcher reads no overrides when the file is absent', () => {
  assert.deepEqual(loadOverrides(join(temp(), 'project-sandbox.json')), {});
});

test('the launcher fails naming project-sandbox.json when the file cannot be parsed', () => {
  const file = join(temp(), 'project-sandbox.json');
  writeFileSync(file, '{');
  assert.throws(() => loadOverrides(file), /project-sandbox\.json/);
});

test('only the keys present replace the factory settings', () => {
  const base = { buildImage: 'a', buildCommand: 'b', runCommand: 'c' };
  assert.deepEqual(mergeOverrides(base, { buildImage: 'z' }), { buildImage: 'z', buildCommand: 'b', runCommand: 'c' });
});

test('a project may override the mutation command, and only that key changes', () => {
  assert.deepEqual(parseProjectSandbox('{"mutationCommand":"cargo mutants"}'), { mutationCommand: 'cargo mutants' });
  const base = { buildImage: 'a', buildCommand: 'b', mutationCommand: 'm', runCommand: 'c' };
  assert.deepEqual(mergeOverrides(base, { mutationCommand: 'cargo mutants' }), { ...base, mutationCommand: 'cargo mutants' });
  assert.throws(() => parseProjectSandbox('{"mutationCommand":1}'), /must be a string/);
});
