import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { existenceDowngrade, gitExists, reviewAll } from '../reviewer.ts';

const finding = (issue: string, level: 'REQUIRED' | 'OPTIONAL' = 'REQUIRED') => ({ level, file: 'a.ts', line: 1, issue, fix: 'add it' });

test('a missing-claim about a name that exists drops to OPTIONAL and says where', () => {
  const result = existenceDowngrade(finding('`deadlineExceeded` is not defined'), () => 'src/time.ts');
  assert.equal(result.level, 'OPTIONAL');
  assert.match(result.issue, /\(`deadlineExceeded` exists at `src\/time\.ts`\)$/);
});

test('a missing-claim about an absent name stays blocking and unchanged', () => {
  const original = finding('`ghost` is missing');
  assert.equal(existenceDowngrade(original, () => null), original);
});

test('a finding without a backticked name is unchanged even when it says missing', () => {
  const original = finding('the handler is missing');
  assert.equal(existenceDowngrade(original, () => 'x.ts'), original);
});

test('a finding that does not claim absence is unchanged', () => {
  const original = finding('`foo` leaks memory');
  assert.equal(existenceDowngrade(original, () => 'x.ts'), original);
});

test('an OPTIONAL finding is left alone', () => {
  const original = finding('`foo` is missing', 'OPTIONAL');
  assert.equal(existenceDowngrade(original, () => 'x.ts'), original);
});

test('the lookup is asked about every token until one exists', () => {
  const result = existenceDowngrade(finding('`a` and `b` do not exist'), (token) => (token === 'b' ? 'b.ts' : null));
  assert.match(result.issue, /`b` exists at `b\.ts`/);
});

function repo(): { dir: string; sha: string } {
  const dir = mkdtempSync(join(tmpdir(), 'existence-'));
  const git = (...args: string[]) => execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8' }).trim();
  git('init', '-q');
  mkdirSync(join(dir, 'deploy'));
  writeFileSync(join(dir, 'deploy', 'hooks.ts'), 'export const deadlineExceeded = 1;\n');
  git('add', '.');
  git('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'x');
  return { dir, sha: git('rev-parse', 'HEAD') };
}

test('git lookup finds a path in the tree and an identifier in a file', () => {
  const { dir, sha } = repo();
  const exists = gitExists(dir, sha);
  assert.equal(exists('deploy/hooks.ts'), 'deploy/hooks.ts');
  assert.equal(exists('deadlineExceeded'), 'deploy/hooks.ts');
  assert.equal(exists('nowhere.ts'), null);
  assert.equal(exists('nothingHere'), null);
  assert.equal(exists('not an identifier'), null);
});

test('a git failure does not throw and finds nothing', () => {
  const exists = gitExists('/nonexistent-dir', 'a'.repeat(40));
  assert.equal(exists('foo'), null);
  assert.equal(exists('a/b.ts'), null);
});

test('reviewAll downgrades an existing-name finding and keeps the review approved', async () => {
  const issue = '`deadlineExceeded` is not defined';
  const ask = async () => ({ args: { reviews: [{ type: 'code', findings: [{ level: 'REQUIRED', file: 'a.ts', line: 1, issue, fix: 'define it' }] }] } });
  const content = 'BRIEF:\nb\n\nDIFF:\n--- a/a.ts\n+++ b/a.ts\n@@ -0,0 +1,1 @@\n+x\n';
  const review = await reviewAll(['code'], ask as never, content, undefined, () => 'deploy/hooks.ts');
  assert.ok('reviews' in review && review.approved);
  assert.match((review as { findings: string[] }).findings[0], /^\[code\] OPTIONAL: .*exists at `deploy\/hooks\.ts`/);
});
