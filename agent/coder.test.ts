import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { WorkDirEnv } from './coder.ts';

const cwd = mkdtempSync(join(tmpdir(), 'work-'));
const env = new WorkDirEnv({ cwd });
const allowed = async (path: string) => (await env.absolutePath(path, BACKGROUND_CONTEXT)).ok;

test('file tools reach files of the working copy', async () => {
  assert.equal(await allowed('src/app.ts'), true);
  assert.equal(await allowed(join(cwd, 'README.md')), true);
  assert.equal(await allowed('..config.json'), true);
});

test('file tools cannot leave the working copy', async () => {
  assert.equal(await allowed('../other/file'), false);
  assert.equal(await allowed('/tls/tls.key'), false);
});

test('file tools cannot touch git metadata, which git would execute', async () => {
  assert.equal(await allowed('.git/config'), false);
  assert.equal(await allowed('.git/hooks/pre-commit'), false);
  assert.equal(await allowed('vendor/.git/config'), false);
});
