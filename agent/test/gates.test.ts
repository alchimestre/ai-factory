import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { FACTORY_PORT, runGates, type LanguageGates } from '../gates.ts';

// One dependency per line, `name version`; a line without a version does not parse.
const fake: LanguageGates = {
  startPattern: /\brun-it\b/,
  entryFile: 'main.fake',
  manifest: 'deps.fake',
  parseManifest: (text) => {
    const found = new Map<string, string>();
    for (const line of text.split('\n').filter(Boolean)) {
      const [name, version] = line.split(' ');
      if (version === undefined) throw new Error(`bad line "${line}"`);
      found.set(name, version);
    }
    return found;
  },
};

test('a changed version of an existing dependency is refused', () => {
  const outcome = runGates(fake, { manifests: { head: 'left 2.0\nright 1.0', base: 'left 1.0\nright 1.0' } });
  assert.equal(outcome.problems.length, 1);
  assert.match(outcome.problems[0], /left changed \(1\.0 on integration, 2\.0 here\)/);
  assert.match(outcome.problems[0], /deps\.fake/);
  assert.deepEqual(outcome.added, []);
});

test('a dependency only in head is reported, not refused', () => {
  const outcome = runGates(fake, { manifests: { head: 'left 1.0\nright 3.1', base: 'left 1.0' } });
  assert.deepEqual(outcome.problems, []);
  assert.deepEqual(outcome.notes, ['Added dependencies: right@3.1']);
  assert.deepEqual(outcome.added, ['right']);
});

test('a dependency only in base is neither refused nor reported', () => {
  const outcome = runGates(fake, { manifests: { head: '', base: 'left 1.0' } });
  assert.deepEqual(outcome, { problems: [], notes: [], added: [] });
});

test('an absent head manifest counts every base dependency as removed and none as added', () => {
  assert.deepEqual(runGates(fake, { manifests: { head: undefined, base: 'left 1.0' } }), { problems: [], notes: [], added: [] });
});

test('an absent base manifest counts every head dependency as added', () => {
  const outcome = runGates(fake, { manifests: { head: 'a 1\nb 2', base: undefined } });
  assert.deepEqual(outcome.notes, ['Added dependencies: a@1, b@2']);
});

test('a head manifest that does not parse is refused naming the manifest and the error', () => {
  const outcome = runGates(fake, { manifests: { head: 'left', base: 'left 1.0' } });
  assert.deepEqual(outcome.problems, ['deps.fake does not parse: bad line "left"']);
});

test('a base manifest that does not parse is refused naming the manifest', () => {
  const outcome = runGates(fake, { manifests: { head: 'left 1.0', base: 'left' } });
  assert.deepEqual(outcome.problems, ['deps.fake does not parse: bad line "left"']);
});

test('a parse failure that is not an Error is still reported', () => {
  const thrower: LanguageGates = { ...fake, parseManifest: () => { throw 'broken'; } };
  assert.deepEqual(runGates(thrower, { manifests: { head: 'x', base: undefined } }).problems, ['deps.fake does not parse: broken']);
});

test('the added-dependency wording can be supplied by the language', () => {
  const wording = { added: (name: string, version: string) => `${name}==${version}` };
  assert.deepEqual(runGates(fake, { manifests: { head: 'a 1', base: '' } }, wording).notes, ['Added dependencies: a==1']);
});

test('the changed-version wording can be supplied by the language', () => {
  const wording = { changed: (name: string, before: string, after: string) => `${name}: ${before} -> ${after}` };
  assert.deepEqual(runGates(fake, { manifests: { head: 'a 2', base: 'a 1' } }, wording).problems, ['a: 1 -> 2']);
});

test('a brief naming a start command is refused with the language wording', () => {
  assert.equal(runGates(fake, { brief: 'Use run-it now' }).problems[0], 'The brief names the start command "run-it": the factory starts the app; remove it.');
  assert.match(runGates(fake, { brief: 'run-it' }, { startAction: 'builds and starts' }).problems[0], /the factory builds and starts the app/);
  assert.deepEqual(runGates(fake, { brief: 'An ordinary brief' }).problems, []);
});

test('the entry file must name the factory port, other files are not checked', () => {
  assert.equal(FACTORY_PORT, 8080);
  assert.deepEqual(runGates(fake, { file: { path: 'main.fake', content: 'listen 8080' } }).problems, []);
  assert.deepEqual(runGates(fake, { file: { path: 'main.fake', content: 'listen 3000' } }).problems, ['main.fake must listen on port 8080']);
  assert.deepEqual(runGates(fake, { file: { path: 'other.fake', content: 'listen 3000' } }).problems, []);
});

test('the checks run in order: brief, port, dependencies', () => {
  const outcome = runGates(fake, { brief: 'run-it', file: { path: 'main.fake', content: '' }, manifests: { head: 'left 2', base: 'left 1' } });
  assert.match(outcome.problems[0], /start command/);
  assert.match(outcome.problems[1], /must listen on port/);
  assert.match(outcome.problems[2], /left changed/);
});

test('the shared program names no language and the port is defined once', () => {
  const source = readFileSync(new URL('../gates.ts', import.meta.url), 'utf8');
  assert.doesNotMatch(source, /\b(node|python|go|rust|zig|npm)\b|package\.json|requirements\.txt|go\.mod|Cargo\.toml|build\.zig/i);
  assert.equal(source.match(/FACTORY_PORT = /g)?.length, 1);
});
