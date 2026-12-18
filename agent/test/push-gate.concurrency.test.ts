import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { runGit } from '../coder.ts';
import { pushRefusal } from '../push-gate.ts';

process.env.GIT_CONFIG_GLOBAL = '/dev/null';
process.env.GIT_CONFIG_NOSYSTEM = '1';

const SLOW_MS = 400;
const FEATURE = 'agents/pod/feature';

async function project() {
  const root = mkdtempSync(join(tmpdir(), 'gate-concurrent-'));
  const remote = join(root, 'remote.git');
  const work = join(root, 'work');
  await runGit('pod', root, ['init', '--bare', '--initial-branch=main', remote]);
  await runGit('pod', root, ['clone', remote, work]);
  await runGit('pod', work, ['checkout', '-B', 'main']);
  mkdirSync(join(work, 'factory'));
  writeFileSync(join(work, 'factory', 'build'), '#!/bin/sh\nnpm test\n');
  writeFileSync(join(work, 'a.js'), 'export const a = 1;\n');
  const git = (args: string[]) => runGit('pod', work, args);
  await git(['add', '--all']);
  await git(['commit', '--message', 'chore: first']);
  await git(['push', 'origin', 'HEAD']);
  await git(['checkout', '-b', FEATURE]);
  return { work, git };
}

test('refusals keep the declared check order when the later checks finish first', async () => {
  const { work, git } = await project();
  rmSync(join(work, 'factory', 'build'));
  mkdirSync(join(work, 'test'));
  writeFileSync(join(work, 'test', 'b.test.js'), `test${'.sk'}ip('x', () => { assert.ok(1); });\n`);
  writeFileSync(join(work, 'config.js'), `export const id = '${'AKIA'}${'ABCDEFGHIJKLMNOP'}';\n`);
  // The gate-script check reads through `git show`, so it ends last; the secret scan ends before it.
  const slowShow = async (args: string[]) => {
    if (args[0] === 'show') await sleep(SLOW_MS);
    return git(args);
  };
  const { refusal } = await pushRefusal(slowShow, 'main');
  const lines = (refusal ?? '').split('\n');
  const at = (pattern: RegExp) => lines.findIndex((line) => pattern.test(line));
  assert.ok(at(/b\.test\.js:1 skips or narrows a test/) > 0);
  assert.ok(at(/config\.js:1 contains a secret/) > at(/b\.test\.js:1 skips/));
  assert.ok(at(/factory\/build was removed/) > at(/config\.js:1 contains a secret/));
});

test('the independent checks overlap in time', async () => {
  const { work, git } = await project();
  writeFileSync(join(work, 'b.js'), 'export const b = 2;\n');
  let delayed = 0;
  let inFlight = 0;
  let mostInFlight = 0;
  const slow = async (args: string[]) => {
    if (args[0] !== 'show' && args[0] !== 'log' && args[1] !== '--show-toplevel') return git(args);
    delayed++;
    mostInFlight = Math.max(mostInFlight, ++inFlight);
    await sleep(SLOW_MS);
    inFlight--;
    return git(args);
  };
  const started = Date.now();
  const { refusal } = await pushRefusal(slow, 'main');
  const elapsed = Date.now() - started;
  assert.equal(refusal, undefined);
  assert.ok(mostInFlight > 1);
  assert.ok(elapsed < delayed * SLOW_MS, `${elapsed} ms for ${delayed} delays of ${SLOW_MS} ms`);
});
