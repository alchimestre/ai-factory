import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { mkdirSync, writeFileSync } from 'node:fs';
import { countQuestion, deleteRefusal, integrationBranch, listFilesUnder, resolveInWorkingCopy, runGit, WorkDirEnv } from '../coder.ts';

// A host's global git config (commit signing, hooks) must not leak into the test's merges and commits.
process.env.GIT_CONFIG_GLOBAL = '/dev/null';
process.env.GIT_CONFIG_NOSYSTEM = '1';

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

test('the helper returns a normalized path relative to the root, or the refusal', async () => {
  const rel = async (path: string) => {
    const result = await resolveInWorkingCopy(path, BACKGROUND_CONTEXT, env);
    return result.ok ? result.value : undefined;
  };
  assert.equal(await rel(''), '');
  assert.equal(await rel('.'), '');
  assert.equal(await rel('./agent/'), 'agent');
  assert.equal(await rel(join(cwd, 'agent', 'a.ts')), join('agent', 'a.ts'));
  assert.equal(await rel('../x'), undefined);
  assert.equal(await rel('/etc'), undefined);
});

test('list_files filters by path, and refuses paths outside the working copy', async () => {
  const repo = mkdtempSync(join(tmpdir(), 'list-'));
  const git = (args: string[]) => runGit('test-coder', repo, args);
  await git(['init', '--initial-branch=main']);
  mkdirSync(join(repo, 'agent'));
  mkdirSync(join(repo, 'other'));
  writeFileSync(join(repo, 'agent', 'coder.ts'), '');
  writeFileSync(join(repo, 'other', 'x.ts'), '');
  writeFileSync(join(repo, 'root.md'), '');
  await git(['add', 'agent/coder.ts']);
  const repoEnv = new WorkDirEnv({ cwd: repo });
  const list = async (path?: string) => {
    const result = await listFilesUnder(git, repoEnv, path);
    const text = ((result.output ?? [])[0] as { text: string }).text;
    const files = text.split('\n').filter(Boolean);
    if (result.isError !== true) files.sort();
    return { error: result.isError === true, files };
  };
  const all = ['agent/coder.ts', 'other/x.ts', 'root.md'];
  assert.deepEqual((await list()).files, all);
  assert.deepEqual((await list('')).files, all);
  assert.deepEqual((await list('.')).files, all);
  for (const path of ['agent', 'agent/', './agent']) assert.deepEqual((await list(path)).files, ['agent/coder.ts']);
  assert.deepEqual((await list('other/x.ts')).files, ['other/x.ts']);
  assert.deepEqual(await list('missing'), { error: false, files: [] });
  assert.deepEqual(await list(':!agent'), { error: false, files: [] });
  assert.deepEqual(await list('../x'), { error: true, files: ['only files of the working copy, outside .git'] });
  assert.equal((await list('/etc')).error, true);
});

test('the fourth question about one feature in a conversation is refused; others count separately', () => {
  const counts = new Map<string, number>();
  const ask = (conversation: string, feature: string) => countQuestion(counts, conversation, feature);
  assert.deepEqual([1, 2, 3, 4].map(() => ask('c1', 'auth')), [true, true, true, false]);
  assert.equal(ask('c1', 'billing'), true);
  assert.equal(ask('c2', 'auth'), true);
});

test('delete refuses files that exist on integration and allows feature-only files', async () => {
  const root = mkdtempSync(join(tmpdir(), 'delete-'));
  const origin = join(root, 'origin.git');
  const clone = join(root, 'clone');
  const git = (args: string[]) => runGit('test-coder', clone, args);
  await runGit('test-coder', root, ['init', '--bare', '--initial-branch=main', origin]);
  await runGit('test-coder', root, ['clone', origin, clone]);
  await git(['checkout', '-B', 'main']);
  writeFileSync(join(clone, 'delivered.txt'), 'x');
  await git(['add', '--all']);
  await git(['commit', '--message', 'init']);
  await git(['push', 'origin', 'HEAD']);
  writeFileSync(join(clone, 'mine.txt'), 'y');
  assert.equal(
    await deleteRefusal('unrelated brief', git, 'delivered.txt', 'delivered.txt'),
    'delivered.txt exists on integration: it belongs to delivered work; change it instead of deleting it. A file may only be deleted when the brief names it',
  );
  assert.match(String(await deleteRefusal(undefined, git, 'delivered.txt', 'delivered.txt')), /only be deleted when the brief names it/);
  assert.match(String(await deleteRefusal('', git, 'delivered.txt', 'delivered.txt')), /exists on integration/);
  assert.equal(await deleteRefusal('delete delivered.txt please', git, 'delivered.txt', 'delivered.txt'), undefined);
  assert.equal(await deleteRefusal('nothing', git, 'mine.txt', 'mine.txt'), undefined);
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
