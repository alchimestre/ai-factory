import { mkdirSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { FEATURE_PATTERN, INTEGRATION, isRepository, runGit } from './coder.ts';
import { draftNote, lookupNotes, type Notes, notesByPath, notesIn, notesIndex, type Quote, refreshNotes } from './notes.ts';
import { HTTP_BAD_REQUEST, HTTP_FORBIDDEN, HTTP_NOT_FOUND, HTTP_OK, logger, readBody, reply, required, serveCallers, DATA_DIR } from './service.ts';

const PORT = 8443;
const WORK_DIR = `${DATA_DIR}/integration`;
const NOTES_DIR = `${DATA_DIR}/truthiness`;
const MAX_NOTE_CHARS = 1_000;
const MAX_QUOTES = 5;
const ORCHESTRATOR = /^orchestrator-\d+$/;
// Outside refs/heads, so the catch-all branch protection does not forbid deleting them.
const CANDIDATES = 'refs/candidates/';
const SHA_PATTERN = /^[0-9a-f]{40}$/;
const BRANCH_PATTERN = /^agents\/[a-z0-9-]+-\d+\/[a-z0-9-]+$/;
const HTTP_CONFLICT = 409;

type MergeRequest = { feature: string; branch: string; sha: string };
type NotesRequest = { query: string; text: string; quotes: Quote[] };
type MergeResult =
  | { status: 'merged'; candidate: string; base: string; sameTree: boolean }
  | { status: 'conflict'; files: string[] }
  | { status: 'already integrated'; integration: string };
type Git = (args: string[]) => Promise<string>;
export type Repo = { dir: string; url: string; podName: string };

const podName = process.env.POD_NAME ?? '';
const log = logger(podName.replace(/-\d+$/, ''));

if (import.meta.main) main();

function main(): void {
  const repo: Repo = { dir: WORK_DIR, url: required('CODE_REPO_URL'), podName };
  const notes = process.env.NOTES === 'off' ? undefined : notesIn(NOTES_DIR, podName);
  mkdirSync(WORK_DIR, { recursive: true });
  serveCallers(PORT, required('CALLERS').split(','), (request, response, caller) => route(request, response, caller, repo, notes), () => {
    log('started', { port: PORT, notes: Boolean(notes) });
    if (!notes) return;
    serialized(async () => {
      const head = await gitIn(repo)(['rev-parse', await freshBase(repo)]);
      void inNotesQueue(() => refreshNotes(notes, repo.dir, head)).catch((error) => log('notes refresh failed', { error: String(error) }));
    }).catch((error) => log('notes refresh failed', { error: String(error) }));
  });
}

// One working copy: a merge and a promotion must not interleave.
let queue: Promise<unknown> = Promise.resolve();
function serialized(work: () => Promise<void>): Promise<void> {
  const run = queue.then(work);
  queue = run.catch(() => undefined);
  return run;
}

// Notes have their own queue, so a draft waiting on its reviewer does not hold up merges.
let notesQueue: Promise<unknown> = Promise.resolve();
function inNotesQueue<T>(work: () => Promise<T>): Promise<T> {
  const run = notesQueue.then(work);
  notesQueue = run.catch(() => undefined);
  return run;
}

function route(request: IncomingMessage, response: ServerResponse, caller: string, repo: Repo, notes: Notes | undefined): Promise<void> {
  if (request.url?.startsWith('/notes')) {
    if (!notes) return Promise.resolve(reply(response, HTTP_NOT_FOUND, { error: 'this factory keeps no notes' }));
    return inNotesQueue(() => handleNotes(request, response, caller, notes));
  }
  if (!ORCHESTRATOR.test(caller)) return Promise.resolve(reply(response, HTTP_FORBIDDEN, { error: 'only the orchestrator merges and promotes' }));
  return serialized(() => handle(request, response, caller, repo, notes));
}

async function handle(request: IncomingMessage, response: ServerResponse, caller: string, repo: Repo, notes: Notes | undefined) {
  const body = JSON.parse(await readBody(request)) as Partial<MergeRequest & { candidate: string }>;
  if (request.method === 'POST' && request.url === '/merges') {
    const { feature = '', branch = '', sha = '' } = body;
    if (!FEATURE_PATTERN.test(feature) || !BRANCH_PATTERN.test(branch) || !SHA_PATTERN.test(sha)) {
      return reply(response, HTTP_BAD_REQUEST, { error: 'needs feature, branch agents/<pod>/<feature> and a full sha' });
    }
    const result = await mergeFeature(repo, { feature, branch, sha });
    log('merge', { caller, feature, branch, sha, ...result });
    return reply(response, HTTP_OK, result);
  }
  if (request.method === 'POST' && request.url === '/promotions') {
    if (!SHA_PATTERN.test(body.candidate ?? '')) return reply(response, HTTP_BAD_REQUEST, { error: 'candidate must be a full sha' });
    const result = await promote(repo, body.candidate ?? '');
    log('promotion', { caller, candidate: body.candidate, ...result });
    reply(response, 'error' in result ? HTTP_CONFLICT : HTTP_OK, result);
    if (notes && 'integration' in result) void inNotesQueue(() => refreshNotes(notes, repo.dir, result.integration)).catch((error) => log('notes refresh failed', { error: String(error) }));
    return;
  }
  reply(response, HTTP_NOT_FOUND, { error: 'POST /merges or POST /promotions only' });
}

// Notes about the code on integration: the orchestrator reads them for the planner and the reviewer; coders look them up and draft new ones.
async function handleNotes(request: IncomingMessage, response: ServerResponse, caller: string, notes: Notes) {
  if (request.method === 'GET' && request.url === '/notes') return reply(response, HTTP_OK, { notes: await notesByPath(notes) });
  if (request.method === 'GET' && request.url === '/notes/index') return reply(response, HTTP_OK, { index: await notesIndex(notes) });
  const { query, text, quotes } = JSON.parse(await readBody(request)) as Partial<NotesRequest>;
  if (request.method === 'POST' && request.url === '/notes/lookup') {
    if (typeof query !== 'string' || !query.trim()) return reply(response, HTTP_BAD_REQUEST, { error: 'needs a query' });
    return reply(response, HTTP_OK, await lookupNotes(notes, query));
  }
  if (request.method === 'POST' && request.url === '/notes/drafts') {
    if (!validDraft(text, quotes)) return reply(response, HTTP_BAD_REQUEST, { error: `needs text up to ${MAX_NOTE_CHARS} characters and 1 to ${MAX_QUOTES} quotes, each a path and one non-empty line` });
    const result = await draftNote(notes, { text: text as string, quotes: quotes as Quote[], author: caller });
    log('note drafted', { caller, ...result });
    return reply(response, HTTP_OK, result);
  }
  reply(response, HTTP_NOT_FOUND, { error: 'GET /notes, GET /notes/index, POST /notes/lookup or POST /notes/drafts only' });
}

function validDraft(text: unknown, quotes: unknown): boolean {
  if (typeof text !== 'string' || !text.trim() || text.length > MAX_NOTE_CHARS) return false;
  if (!Array.isArray(quotes) || !quotes.length || quotes.length > MAX_QUOTES) return false;
  return quotes.every((quote: Partial<Quote>) => typeof quote?.path === 'string' && quote.path !== '' && typeof quote.line === 'string' && quote.line.trim() !== '' && !quote.line.includes('\n'));
}

// Merges `sha` from the feature branch onto integration (main while integration does not exist) and pushes the
// result as a candidate ref; integration itself moves only on promotion. `sameTree` says the merge changed nothing
// in the delivered code, so the checks that passed on `sha` hold for the candidate.
export async function mergeFeature(repo: Repo, { feature, branch, sha }: MergeRequest): Promise<MergeResult> {
  const git = gitIn(repo);
  const base = await freshBase(repo);
  if (!(await isAncestor(git, sha, `origin/${branch}`))) throw new Error(`${sha} is not on ${branch}`);
  if (await isAncestor(git, sha, base)) return { status: 'already integrated', integration: await git(['rev-parse', base]) };
  await git(['checkout', '--detach', base]);
  try {
    await git(['merge', '--no-ff', '--message', `Integrate ${branch} at ${sha}`, sha]);
  } catch (failure) {
    const files = (await git(['diff', '--name-only', '--diff-filter=U'])).split('\n').filter(Boolean);
    if (files.length) {
      await git(['merge', '--abort']);
      return { status: 'conflict', files };
    }
    await abortMerge(git);
    const { stderr, message } = failure as { stderr?: string; message: string };
    throw new Error(`git merge of ${sha} failed without conflicts: ${stderr?.trim() || message}`);
  }
  const candidate = await git(['rev-parse', 'HEAD']);
  await git(['push', 'origin', `HEAD:${CANDIDATES}${feature}-${candidate.slice(0, 12)}`]);
  const sameTree = (await git(['rev-parse', 'HEAD^{tree}'])) === (await git(['rev-parse', `${sha}^{tree}`]));
  return { status: 'merged', candidate, base: await git(['rev-parse', base]), sameTree };
}

// A failed abort is ignored only when no merge is in progress, which is what `git merge --abort` complains about.
async function abortMerge(git: Git): Promise<void> {
  try {
    await git(['merge', '--abort']);
  } catch (error) {
    const inProgress = await git(['rev-parse', '--verify', '--quiet', 'MERGE_HEAD']).then(() => true, () => false);
    if (inProgress) throw error;
  }
}

// Fast-forwards integration to a candidate; refuses one that does not contain the current integration head.
export async function promote(repo: Repo, candidate: string): Promise<{ integration: string } | { error: string }> {
  const git = gitIn(repo);
  const base = await freshBase(repo);
  if (!(await isAncestor(git, base, candidate))) return { error: `integration moved past the base of ${candidate}; merge again` };
  await git(['push', 'origin', `${candidate}:refs/heads/${INTEGRATION}`]);
  await pruneCandidates(git, candidate).catch((error) => log('prune failed', { error: String(error) }));
  return { integration: candidate };
}

// Every candidate not built on top of the new integration head is either promoted or can never be.
async function pruneCandidates(git: Git, integration: string): Promise<void> {
  const listing = await git(['ls-remote', 'origin', `${CANDIDATES}*`]);
  const stale: string[] = [];
  for (const line of listing.split('\n').filter(Boolean)) {
    const [sha, ref] = line.split('\t');
    if (sha === integration || !(await isAncestor(git, integration, sha))) stale.push(`:${ref}`);
  }
  if (stale.length) await git(['push', 'origin', ...stale]);
}

export async function freshBase(repo: Repo): Promise<string> {
  const git = gitIn(repo);
  if (!(await isRepository(repo.dir))) await git(['clone', '--config', 'core.symlinks=false', repo.url, '.']);
  await git(['fetch', '--prune', 'origin', '+refs/heads/*:refs/remotes/origin/*']);
  await git(['reset', '--hard']);
  await git(['clean', '-ffdx']);
  const hasIntegration = await git(['branch', '--remotes', '--list', `origin/${INTEGRATION}`]);
  return hasIntegration ? `origin/${INTEGRATION}` : 'origin/main';
}

async function isAncestor(git: Git, ancestor: string, descendant: string): Promise<boolean> {
  try {
    await git(['merge-base', '--is-ancestor', ancestor, descendant]);
    return true;
  } catch {
    return false;
  }
}

export function gitIn({ dir, podName: name }: Repo): Git {
  return (args) => runGit(name, dir, args);
}
