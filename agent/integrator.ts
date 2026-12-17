import { mkdirSync } from 'node:fs';
import { lstat, mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join, resolve, sep } from 'node:path';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { FEATURE_PATTERN, INTEGRATION, isRepository, runGit } from './coder.ts';
import { SKELETON_COMMIT_SUBJECT, skeletonProblem, type SkeletonFile } from './skeleton.ts';
import { BadRequest, HTTP_BAD_REQUEST, HTTP_FORBIDDEN, HTTP_NOT_FOUND, HTTP_OK, logger, readJson, reply, required, serveCallers, DATA_DIR } from './service.ts';

const PORT = 8443;
const WORK_DIR = `${DATA_DIR}/integration`;
const ORCHESTRATOR = /^orchestrator-\d+$/;
// Outside refs/heads, so the catch-all branch protection does not forbid deleting them.
const CANDIDATES = 'refs/candidates/';
const SHORT_SHA_LENGTH = 12;
const SHA_PATTERN = /^[0-9a-f]{40}$/;
const BRANCH_PATTERN = /^agents\/[a-z0-9-]+-\d+\/[a-z0-9-]+$/;
const HTTP_CONFLICT = 409;

type MergeRequest = { feature: string; branch: string; sha: string };
type MergeResult =
  | { status: 'merged'; candidate: string; base: string; sameTree: boolean }
  | { status: 'conflict'; files: string[] }
  | { status: 'skeleton'; paths: string[] }
  | { status: 'already integrated'; integration: string };
type Git = (args: string[]) => Promise<string>;
export type Repo = { dir: string; url: string; podName: string };

const podName = process.env.POD_NAME ?? '';
const log = logger(podName.replace(/-\d+$/, ''));

if (import.meta.main) main();

function main(): void {
  const repo: Repo = { dir: WORK_DIR, url: required('CODE_REPO_URL'), podName };
  mkdirSync(WORK_DIR, { recursive: true });
  serveCallers(PORT, required('CALLERS').split(','), (request, response, caller) => route(request, response, caller, repo), () => log('started', { port: PORT }));
}

// One working copy: a merge and a promotion must not interleave.
let queue: Promise<unknown> = Promise.resolve();
function serialized(work: () => Promise<void>): Promise<void> {
  const run = queue.then(work);
  queue = run.catch(() => undefined);
  return run;
}

function route(request: IncomingMessage, response: ServerResponse, caller: string, repo: Repo): Promise<void> {
  if (!ORCHESTRATOR.test(caller)) return Promise.resolve(reply(response, HTTP_FORBIDDEN, { error: 'only the orchestrator merges and promotes' }));
  return serialized(() => handle(request, response, caller, repo));
}

async function handle(request: IncomingMessage, response: ServerResponse, caller: string, repo: Repo) {
  const body = await readJson<MergeRequest & { candidate: string }>(request);
  if (request.method === 'POST' && request.url === '/merges') {
    const { feature = '', branch = '', sha = '' } = body;
    if (!FEATURE_PATTERN.test(feature) || !BRANCH_PATTERN.test(branch) || !SHA_PATTERN.test(sha)) {
      return reply(response, HTTP_BAD_REQUEST, { error: 'needs feature, branch agents/<pod>/<feature> and a full sha' });
    }
    const result = await mergeFeature(repo, { feature, branch, sha });
    log('merge', { caller, feature, branch, sha, ...result });
    if (result.status === 'skeleton') return reply(response, HTTP_CONFLICT, { error: `the candidate changes shared skeleton files: ${result.paths.join(', ')}`, paths: result.paths });
    return reply(response, HTTP_OK, result);
  }
  if (request.method === 'POST' && (request.url === '/skeleton' || request.url === '/skeleton/candidates')) {
    const files = (body as { files?: unknown }).files;
    const problem = skeletonProblem(files);
    if (problem) return reply(response, HTTP_BAD_REQUEST, { error: problem });
    const install = request.url === '/skeleton';
    const result = install ? await installSkeleton(repo, files as SkeletonFile[]) : await skeletonCandidate(repo, files as SkeletonFile[]);
    log(install ? 'skeleton' : 'skeleton candidate', { caller, ...result });
    return reply(response, HTTP_OK, result);
  }
  if (request.method === 'POST' && request.url === '/promotions') {
    if (!SHA_PATTERN.test(body.candidate ?? '')) return reply(response, HTTP_BAD_REQUEST, { error: 'candidate must be a full sha' });
    const result = await promote(repo, body.candidate ?? '');
    log('promotion', { caller, candidate: body.candidate, ...result });
    return reply(response, 'error' in result ? HTTP_CONFLICT : HTTP_OK, result);
  }
  reply(response, HTTP_NOT_FOUND, { error: 'POST /merges, POST /promotions, POST /skeleton or POST /skeleton/candidates only' });
}

// Merges `sha` from the feature branch onto integration (main while integration does not exist) and pushes the
// result as a candidate ref; integration itself moves only on promotion. `sameTree` says the merge changed nothing
// in the delivered code, so the checks that passed on `sha` hold for the candidate.
export async function mergeFeature(repo: Repo, { feature, branch, sha }: MergeRequest): Promise<MergeResult> {
  const git = gitIn(repo);
  const base = await freshBase(repo);
  if (!(await isAncestor(git, sha, `origin/${branch}`))) throw new BadRequest(`${sha} is not on ${branch}`);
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
  const touched = (await git(['diff', '--no-renames', '--name-only', base, 'HEAD'])).split('\n').filter(Boolean);
  const recorded = await recordedSkeleton(repo);
  const protectedPaths = touched.filter((path) => recorded.has(path));
  if (protectedPaths.length) return { status: 'skeleton', paths: protectedPaths };
  const candidate = await git(['rev-parse', 'HEAD']);
  await git(['push', 'origin', `HEAD:${CANDIDATES}${feature}-${candidate.slice(0, SHORT_SHA_LENGTH)}`]);
  const sameTree = (await git(['rev-parse', 'HEAD^{tree}'])) === (await git(['rev-parse', `${sha}^{tree}`]));
  return { status: 'merged', candidate, base: await git(['rev-parse', base]), sameTree };
}

// The skeleton paths are kept inside .git, which `freshBase` neither resets nor cleans.
const skeletonRecord = (repo: Repo) => join(repo.dir, '.git', 'skeleton-paths.json');

async function recordedSkeleton(repo: Repo): Promise<Set<string>> {
  try {
    return new Set(JSON.parse(await readFile(skeletonRecord(repo), 'utf8')) as string[]);
  } catch {
    return new Set();
  }
}

// Writes every skeleton file that is absent on integration in one commit pushed to integration, and records all the paths as untouchable.
export async function installSkeleton(repo: Repo, files: SkeletonFile[]): Promise<{ written: string[]; unchanged: string[] }> {
  const result = await commitSkeleton(repo, files);
  if (result.written.length) await gitIn(repo)(['push', 'origin', `HEAD:refs/heads/${INTEGRATION}`]);
  const recorded = await recordedSkeleton(repo);
  for (const { path } of files) recorded.add(path);
  await writeFile(skeletonRecord(repo), JSON.stringify([...recorded]));
  return result;
}

// The same commit as `installSkeleton`, pushed as a candidate for a build to check; integration and the recorded paths stay as they are.
export async function skeletonCandidate(repo: Repo, files: SkeletonFile[]): Promise<{ candidate: string }> {
  await commitSkeleton(repo, files);
  const git = gitIn(repo);
  const candidate = await git(['rev-parse', 'HEAD']);
  await git(['push', 'origin', `HEAD:${CANDIDATES}skeleton-${candidate.slice(0, SHORT_SHA_LENGTH)}`]);
  return { candidate };
}

// Checks out integration and commits the absent files on it, without pushing.
async function commitSkeleton(repo: Repo, files: SkeletonFile[]): Promise<{ written: string[]; unchanged: string[] }> {
  const git = gitIn(repo);
  const base = await freshBase(repo);
  await git(['checkout', '--detach', base]);
  const root = resolve(repo.dir);
  const written: string[] = [];
  const unchanged: string[] = [];
  for (const { path, content } of files) {
    const exists = await git(['cat-file', '-e', `${base}:${path}`]).then(() => true, () => false);
    if (exists) {
      unchanged.push(path);
      continue;
    }
    const target = resolve(root, path);
    if (!target.startsWith(root + sep)) throw new BadRequest(`path ${path} is outside the repository`);
    // A symlink or a file in the way would send the write outside the repository or make mkdir fail.
    let walked = root;
    for (const part of path.split('/').filter(Boolean)) {
      walked = join(walked, part);
      const info = await lstat(walked).catch(() => undefined);
      if (!info) break;
      if (info.isSymbolicLink()) throw new BadRequest(`path ${path} goes through a symlink`);
      if (!info.isDirectory() && walked !== target) throw new BadRequest(`path ${path} goes through a file`);
    }
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, content);
    written.push(path);
  }
  if (written.length) {
    await git(['--literal-pathspecs', 'add', '--', ...written]);
    await git(['commit', '--message', SKELETON_COMMIT_SUBJECT]);
  }
  return { written, unchanged };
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
