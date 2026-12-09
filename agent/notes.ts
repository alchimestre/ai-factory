import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { runGit } from './coder.ts';

const CLI = fileURLToPath(import.meta.resolve('truthiness/src/cli.ts'));
// A draft review makes up to four reviewer calls of up to 30 s each.
const CLI_TIMEOUT_MS = 180_000;
const CLI_MAX_OUTPUT_BYTES = 16_000_000;
const ID_HEX_CHARS = 12;
const SCOPE = 'repo';
// Truthiness stamps notes at the last commit outside its own directory.
const STORE_DIR = '.truthiness';

export type Notes = { store: string; pending: string; tree: string; podName: string };
export type Quote = { path: string; line: string };
export type Draft = { text: string; quotes: Quote[]; author: string };
export type DraftResult = { id: string; published: number; pending: number; pendingReasons: object[] };

export function notesIn(dir: string, podName: string): Notes {
  return { store: `${dir}/canonical.jsonl`, pending: `${dir}/pending`, tree: `${dir}/tree`, podName };
}

// The tree is a worktree of `repoDir` kept at the integration head: notes are seeded and checked against it, and
// drafts that quoted code not yet integrated are restamped and reviewed again once that code reaches the head.
export async function refreshNotes(notes: Notes, repoDir: string, head: string): Promise<void> {
  if (existsSync(notes.tree)) await runGit(notes.podName, notes.tree, ['checkout', '--detach', head]);
  else {
    await runGit(notes.podName, repoDir, ['worktree', 'prune']);
    await runGit(notes.podName, repoDir, ['worktree', 'add', '--detach', notes.tree, head]);
  }
  await truthiness(notes, ['bootstrap', notes.store, notes.pending]);
}

export async function notesByPath(notes: Notes): Promise<Record<string, string[]>> {
  const output = await truthiness(notes, ['anchors', notes.store, await revisionOf(notes)]);
  return (JSON.parse(output) as { notes: Record<string, string[]> }).notes;
}

export async function notesIndex(notes: Notes): Promise<string> {
  return truthiness(notes, ['index', notes.store, SCOPE, await revisionOf(notes)]);
}

export async function lookupNotes(notes: Notes, query: string): Promise<object> {
  const request = JSON.stringify({ mode: 'sparse', query, scope: SCOPE, revision: await revisionOf(notes) });
  return JSON.parse(await truthiness(notes, ['query', notes.store], request)) as object;
}

// Each quote must be a whole line of a file on the integration head; the reviewer checks the text against those files.
export async function draftNote(notes: Notes, { text, quotes, author }: Draft): Promise<DraftResult> {
  const revision = await revisionOf(notes);
  const id = `${author}-${createHash('sha256').update(text).digest('hex').slice(0, ID_HEX_CHARS)}`;
  const recorded = { recorded_at: new Date().toISOString(), recorded_by: author };
  const anchors = [...new Set(quotes.map(({ path }) => path))].map((path) => ({ path }));
  const records: object[] = [{ id, kind: 'claim', text, scope: SCOPE, anchors, check: null, ...recorded }];
  quotes.forEach(({ path, line }, position) => {
    const quoteId = `${id}-quote-${position}`;
    const context = { revision, source_event_id: quoteId, check_session: author };
    records.push({ id: quoteId, kind: 'observation', content: line, source_ref: `${revision}:${path}`, captured_at: recorded.recorded_at, context, ...recorded });
    const assessment = { outcome: 'supports', scope: SCOPE, revision };
    records.push({ id: `${quoteId}-evidence`, kind: 'evidence_for', from: quoteId, to: id, rationale: 'Quoted line', assessment, ...recorded });
  });
  await mkdir(notes.pending, { recursive: true });
  const file = `${notes.pending}/${id}.jsonl`;
  await writeFile(file, records.map((record) => `${JSON.stringify(record)}\n`).join(''));
  const outcome = JSON.parse(await truthiness(notes, ['review-pending', notes.store, file])) as Omit<DraftResult, 'id'>;
  return { id, ...outcome };
}

async function revisionOf(notes: Notes): Promise<string> {
  const lastSourceChange = await runGit(notes.podName, notes.tree, ['log', '-1', '--format=%H', 'HEAD', '--', ':(top)', `:(top,exclude)${STORE_DIR}`]);
  return lastSourceChange || runGit(notes.podName, notes.tree, ['rev-parse', 'HEAD']);
}

function truthiness(notes: Notes, args: string[], input = ''): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = execFile('bun', [CLI, ...args], { cwd: notes.tree, timeout: CLI_TIMEOUT_MS, maxBuffer: CLI_MAX_OUTPUT_BYTES }, (error, stdout, stderr) => {
      if (error) reject(new Error(`truthiness ${args[0]}: ${stderr.trim() || error.message}`));
      else resolve(stdout);
    });
    child.stdin?.end(input);
  });
}
