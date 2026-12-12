import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { resolveInWorkingCopy, WorkDirEnv } from '../coder.ts';
import { grepChecked, grepWorkingCopy } from '../grep.ts';

const cwd = mkdtempSync(join(tmpdir(), 'grep-'));
execFileSync('git', ['init', '-q'], { cwd });
mkdirSync(join(cwd, 'src'));
writeFileSync(join(cwd, 'a.txt'), 'one\nneedle here\nthree\nneedle again\n');
writeFileSync(join(cwd, 'src/b.txt'), 'plain\n');
writeFileSync(join(cwd, 'many.txt'), 'hit\n'.repeat(250));
writeFileSync(join(cwd, 'long.txt'), `longline${'x'.repeat(500)}\n`);

test('a pattern found in one file returns path:line:text lines', async () => {
  const result = await grepWorkingCopy(cwd, 'needle', '');
  assert.equal(result.isError, undefined);
  assert.equal(result.text, 'a.txt:2:needle here\na.txt:4:needle again');
});

test('path limits the search to that directory', async () => {
  assert.equal((await grepWorkingCopy(cwd, 'needle', 'src')).text, 'No matches.');
  assert.equal((await grepWorkingCopy(cwd, 'plain', 'src')).text, 'src/b.txt:1:plain');
});

test('path may name one file', async () => {
  assert.equal((await grepWorkingCopy(cwd, 'needle', 'a.txt')).text, 'a.txt:2:needle here\na.txt:4:needle again');
  assert.equal((await grepWorkingCopy(cwd, 'plain', 'a.txt')).text, 'No matches.');
});

test('a path outside the working copy is refused and no search runs', async () => {
  const env = new WorkDirEnv({ cwd });
  const resolve = (p: string) => resolveInWorkingCopy(p, BACKGROUND_CONTEXT, env);
  const refused = await grepChecked(cwd, 'needle', '../x', resolve);
  assert.equal(refused.isError, true);
  assert.match(refused.text, /only files of the working copy/);
  const allowed = await grepChecked(cwd, 'needle', 'src', resolve);
  assert.deepEqual(allowed, { text: 'No matches.' });
});

test('an empty pattern is refused before the path is resolved', async () => {
  let resolved = false;
  const result = await grepChecked(cwd, '', 'src', async () => {
    resolved = true;
    return { ok: true, value: 'src' };
  });
  assert.equal(result.isError, true);
  assert.equal(resolved, false);
});

test('more than 200 matches are cut with a count of those left out', async () => {
  const lines = (await grepWorkingCopy(cwd, '^hit$', '')).text.split('\n');
  assert.equal(lines.length, 201);
  assert.equal(lines[200], '... 50 more matches left out');
});

test('a long output line is cut to 300 characters', async () => {
  const result = await grepWorkingCopy(cwd, 'longline', '');
  assert.equal(result.text.length, 300);
  assert.ok(result.text.startsWith('long.txt:1:longline'));
});

test('a long line in a capped result is cut and the notice is not', async () => {
  const lines = (await grepWorkingCopy(cwd, 'longline|^hit$', '')).text.split('\n');
  assert.equal(lines.length, 201);
  assert.equal(lines[0].length, 300);
  assert.ok(lines[0].startsWith('long.txt:1:longline'));
  assert.equal(lines[199], 'many.txt:199:hit');
  assert.equal(lines[200], '... 51 more matches left out');
});

test('no match is a normal result', async () => {
  const result = await grepWorkingCopy(cwd, 'absent-word', '');
  assert.deepEqual(result, { text: 'No matches.' });
});

test('an invalid regular expression is an error', async () => {
  assert.equal((await grepWorkingCopy(cwd, '(', '')).isError, true);
});

test('an empty pattern is an error', async () => {
  assert.equal((await grepWorkingCopy(cwd, '', '')).isError, true);
  assert.equal((await grepWorkingCopy(cwd, undefined, '')).isError, true);
});
