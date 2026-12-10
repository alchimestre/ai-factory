import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { draftNote, lookupNotes, notesByPath, notesIn, notesIndex, refreshNotes } from './notes.ts';
import { notesFor } from './reviewer.ts';

process.env.GIT_CONFIG_GLOBAL = '/dev/null';
process.env.GIT_CONFIG_NOSYSTEM = '1';

const LIMIT_LINE = 'const MAX_ITEMS = 50;';
const ROUTE_LINE = "app.get('/items', list);";
const REVIEW_WAIT_MS = 20_000;
const POLL_MS = 250;

test('a reviewed note reaches the index, the per-file notes and lookup; one quoting code not yet integrated waits for it', async () => {
  const root = mkdtempSync(join(tmpdir(), 'notes-'));
  const repo = join(root, 'repo');
  const first = commit(repo, { 'server.js': `${LIMIT_LINE}\n${ROUTE_LINE}\n` });
  const reviewer = join(root, 'reviewer');
  writeFileSync(reviewer, '#!/usr/bin/env bun\nconst { candidates } = await Bun.stdin.json();\nconsole.log(JSON.stringify(candidates.map((candidate) => candidate.id)));\n', { mode: 0o700 });
  process.env.TRUTHINESS_REVIEWER = reviewer;
  const notes = notesIn(join(root, 'truthiness'), 'integrator-0');
  await refreshNotes(notes, repo, first);

  const limit = await draftNote(notes, { text: 'GET /items returns at most 50 items.', quotes: [{ path: 'server.js', line: LIMIT_LINE }], author: 'coder-0' });
  assert.equal(limit.published, 1);
  assert.deepEqual(await notesByPath(notes), { 'server.js': ['GET /items returns at most 50 items.'] });
  assert.match(await notesIndex(notes), /at most 50 items/);
  assert.match(JSON.stringify(await lookupNotes(notes, 'items limit')), /at most 50 items/);

  const sortLine = "const ORDER = 'newest';";
  const early = await draftNote(notes, { text: 'Items are listed newest first.', quotes: [{ path: 'server.js', line: sortLine }], author: 'coder-1' });
  assert.equal(early.published, 0);
  const second = commit(repo, { 'server.js': `${LIMIT_LINE}\n${ROUTE_LINE}\n${sortLine}\n` });
  await refreshNotes(notes, repo, second);
  await waitFor(async () => JSON.stringify(await notesByPath(notes)).includes('newest first'));
});

test('the reviewer sees only notes on the files its diff touches', () => {
  const diff = 'diff --git a/server.js b/server.js\n--- a/server.js\n+++ b/server.js\n';
  const known = notesFor(diff, { 'server.js': ['GET /items returns at most 50 items.'], 'db.js': ['Writes are serialized.'] });
  assert.match(known, /server\.js: GET \/items returns at most 50 items\./);
  assert.doesNotMatch(known, /db\.js/);
  assert.equal(notesFor(diff, {}), '');
});

function commit(dir: string, files: Record<string, string>): string {
  execFileSync('git', ['init', '--quiet', '--initial-branch=main', dir]);
  for (const [path, text] of Object.entries(files)) writeFileSync(join(dir, path), text);
  const git = (...args: string[]) => execFileSync('git', ['-C', dir, '-c', 'user.name=test', '-c', 'user.email=test@example.com', ...args], { encoding: 'utf8' }).trim();
  git('add', '--all');
  git('commit', '--quiet', '--message', 'change');
  return git('rev-parse', 'HEAD');
}

// Truthiness reviews restamped drafts in a detached process that exposes no completion signal, so the test polls the store.
async function waitFor(condition: () => Promise<boolean>): Promise<void> {
  const deadline = Date.now() + REVIEW_WAIT_MS;
  while (!(await condition())) {
    if (Date.now() > deadline) throw new Error(`condition not met in ${REVIEW_WAIT_MS} ms`);
    await new Promise((resolve) => setTimeout(resolve, POLL_MS));
  }
}
