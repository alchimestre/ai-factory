import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { copyJourneys, suffixFeatures } from '../journeys.ts';

test('feature names in the first line take the run suffix', () => {
  assert.equal(suffixFeatures('Features: a, b\nnotes a', '-123'), 'Features: a-123, b-123\nnotes a');
});

test('no suffix leaves the names as they are', () => {
  assert.equal(suffixFeatures('Features: a,b\n', ''), 'Features: a, b\n');
});

test('a file without a Features line is copied unchanged', () => {
  assert.equal(suffixFeatures('whatever', '-1'), 'whatever');
});

test('a journey is copied with features.txt and json steps only, names suffixed', () => {
  const scenarios = mkdtempSync(join(tmpdir(), 'src-'));
  const work = mkdtempSync(join(tmpdir(), 'work-'));
  const dir = join(scenarios, 'e2e', 'signup');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'features.txt'), 'Features: a, b\n');
  writeFileSync(join(dir, '01-step.json'), '{}');
  writeFileSync(join(dir, 'notes.md'), 'x');
  copyJourneys(scenarios, work, '-9');
  assert.deepEqual(readdirSync(join(work, 'e2e', 'signup')).sort(), ['01-step.json', 'features.txt']);
  assert.equal(readFileSync(join(work, 'e2e', 'signup', 'features.txt'), 'utf8'), 'Features: a-9, b-9\n');
});

test('a journey directory with an unsafe name is not copied', () => {
  const scenarios = mkdtempSync(join(tmpdir(), 'src-'));
  const work = mkdtempSync(join(tmpdir(), 'work-'));
  mkdirSync(join(scenarios, 'e2e', 'Bad.Name'), { recursive: true });
  writeFileSync(join(scenarios, 'e2e', 'Bad.Name', 'features.txt'), 'Features: a\n');
  copyJourneys(scenarios, work, '');
  assert.equal(existsSync(join(work, 'e2e', 'Bad.Name')), false);
});

test('a project without e2e copies nothing', () => {
  const scenarios = mkdtempSync(join(tmpdir(), 'src-'));
  const work = mkdtempSync(join(tmpdir(), 'work-'));
  copyJourneys(scenarios, work, '');
  assert.equal(existsSync(join(work, 'e2e')), false);
});
