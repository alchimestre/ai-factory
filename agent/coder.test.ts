import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { integrationBranch, runGit, WorkDirEnv } from './coder.ts';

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

test('integration falls back to main until the integration branch exists', async () => {
  const root = mkdtempSync(join(tmpdir(), 'integration-'));
  const origin = join(root, 'origin.git');
  const seed = join(root, 'seed');
  const clone = join(root, 'clone');
  const runIn = (dir: string) => (args: string[]) => runGit('test-coder', dir, args);
  await runIn(root)(['init', '--bare', '--initial-branch=main', origin]);
  await runIn(root)(['init', '--initial-branch=main', seed]);
  await runIn(seed)(['commit', '--allow-empty', '--message', 'init']);
  await runIn(seed)(['push', origin, 'HEAD:refs/heads/main']);
  await runIn(root)(['clone', origin, clone]);
  assert.equal(await integrationBranch(runIn(clone)), 'main');
  await runIn(clone)(['push', 'origin', 'HEAD:refs/heads/integration']);
  await runIn(clone)(['fetch', '--prune', 'origin']);
  assert.equal(await integrationBranch(runIn(clone)), 'integration');
});
