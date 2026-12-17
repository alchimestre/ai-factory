import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { defineTool } from '@earendil-works/pi-durable';
import { arr, obj, opt, str } from '@earendil-works/pi-schema';
import { askForCall } from './advisor.ts';
import { FEATURE_PATTERN } from './coder.ts';
import { freshBase, gitIn, type Repo } from './integrator.ts';
import type { Models } from '@earendil-works/pi-ai';
import { REVIEW_NAMES } from './brief.ts';
import { factoryModels, type ModelSpec, parseModelSpec } from './model.ts';
import { type Evidence, parseEvidence, screenshotsOf, violationsText } from './evidence.ts';
import { HTTP_BAD_REQUEST, HTTP_NOT_FOUND, HTTP_OK, logger, readJson, reply, required, serveCallers, DATA_DIR, PROMPT_DIR } from './service.ts';

export type ReviewType = typeof REVIEW_NAMES[number];

const PORT = 8443;
const WORK_DIR = `${DATA_DIR}/review`;
const MAX_DIFF_CHARS = 120_000;
const SHA_PATTERN = /^[0-9a-f]{40}$/;

type ReviewRequest = { feature: string; brief: string; sha: string; types: unknown; evidence?: unknown };
export type TypeReview = { type: ReviewType; approved: boolean; findings: string[] };
export const REVIEW_MERGES = ['advisory', 'judge'] as const;
export type ReviewMerge = typeof REVIEW_MERGES[number];
export type Judged = { approved: boolean; findings: string; unsure?: true; disputed?: string[] };
export type Review = { approved: boolean; findings: string[]; reviews: TypeReview[]; judged?: Judged } | { error: string; judged?: Judged };
type Answer = { args: Record<string, unknown> } | { error: string };
type AskJudge = (content: string) => Promise<Answer>;
// One model call: the types it answers together and the content to review; evidence only for ui and ux.
type Ask = (types: ReviewType[], content: string, evidence?: Evidence) => Promise<Answer>;
type Level = typeof LEVELS[number];
type Finding = { level: Level; file: string; line: number; issue: string; fix: string; briefQuote?: string };

const LEVELS = ['CRITICAL', 'REQUIRED', 'OPTIONAL', 'NIT'] as const;
const MAX_FINDINGS = 10;

// The schema helpers have no integer, enum or nullable: these are plain JSON-schema fragments typed as the string helper's result.
type Schema = ReturnType<typeof str>;
const raw = (schema: Record<string, unknown>) => schema as unknown as Schema;
const levelSchema = raw({ type: 'string', enum: [...LEVELS], description: 'CRITICAL, REQUIRED, OPTIONAL or NIT' });
const lineSchema = raw({ type: 'integer', description: 'Line number in the new version of the file' });
const RECEIPT = { output: [{ type: 'text' as const, text: 'recorded' }], isError: false };

export const REVIEW_TOOL = defineTool({
  name: 'submit_review',
  description: `Submit your review. Call it exactly once. Give one entry in reviews per review type you were asked for, with at most ${MAX_FINDINGS} findings each.`,
  parameters: obj({
    reviews: arr(obj({
      type: raw({ type: 'string', enum: [...REVIEW_NAMES], description: 'The review type' }),
      findings: arr(obj({
        level: levelSchema,
        file: str({ description: 'Path of the file' }),
        line: lineSchema,
        issue: str({ description: 'What is wrong' }),
        fix: str({ description: 'What to change' }),
        briefQuote: opt(str({ description: 'Exact words from the brief that the diff breaks' })),
      })),
    })),
  }),
  execute: async () => RECEIPT,
});

export const JUDGE_TOOL = defineTool({
  name: 'submit_judgement',
  description: 'Submit your judgement. Call it exactly once. findings is the merged list; disputed holds the 0-based positions in findings of CRITICAL findings you cannot settle.',
  parameters: obj({
    findings: arr(obj({
      source: raw({ type: ['integer', 'null'], description: 'Number of the reviewer finding this keeps, or null for a new finding' }),
      level: levelSchema,
      file: str({ description: 'Path of the file' }),
      line: lineSchema,
      issue: str({ description: 'What is wrong' }),
      fix: str({ description: 'What to change' }),
    })),
    disputed: arr(raw({ type: 'integer' })),
  }),
  execute: async () => RECEIPT,
});
type Setup = { models: Models; spec: ModelSpec; judgeSpec: ModelSpec; prompts: Record<ReviewType, string>; rules: string; merge: ReviewMerge; judgePrompt: string };

const podName = process.env.POD_NAME ?? '';
const log = logger(podName.replace(/-\d+$/, ''));

if (import.meta.main) main();

function main(): void {
  const repo: Repo = { dir: WORK_DIR, url: required('CODE_REPO_URL'), podName };
  const defaultSpec = required('MODEL');
  const merge = parseReviewMerge(process.env.REVIEW_MERGE);
  const judgeModel = process.env.REVIEW_JUDGE_MODEL || defaultSpec;
  const judgePrompt = readFileSync(`${PROMPT_DIR}/review-judge.md`, 'utf8');
  const prompts = Object.fromEntries(REVIEW_NAMES.map((type) => [type, readFileSync(`${PROMPT_DIR}/reviewer-${type}.md`, 'utf8')])) as Record<ReviewType, string>;
  const rules = readFileSync(`${PROMPT_DIR}/reviewer-rules.md`, 'utf8');
  const setup: Setup = { models: factoryModels(), spec: parseModelSpec(defaultSpec), judgeSpec: parseModelSpec(judgeModel), prompts, rules, merge, judgePrompt };
  mkdirSync(WORK_DIR, { recursive: true });
  serveCallers(PORT, required('CALLERS').split(','), (request, response, caller) => handle(request, response, caller, repo, setup),
    () => log('started', { port: PORT, model: defaultSpec, merge, judgeSpec: judgeModel }));
}

// REVIEW_MERGE: how reviews affect delivery; absent means advisory.
export function parseReviewMerge(raw: string | undefined): ReviewMerge {
  if (raw === undefined || raw === '') return 'advisory';
  if (!(REVIEW_MERGES as readonly string[]).includes(raw)) throw new Error(`REVIEW_MERGE has unknown value ${raw}; expected one of: ${REVIEW_MERGES.join(', ')}`);
  return raw as ReviewMerge;
}

// A fence of backticks longer than any backtick run in the text, so the text cannot close it.
function fenced(label: string, text: string): string {
  const longest = Math.max(0, ...(text.match(/`+/g) ?? []).map((run) => run.length));
  const fence = '`'.repeat(Math.max(3, longest + 1));
  return `${fence}${label}\n${text}\n${fence}`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

// One submitted finding, or undefined when it is not an object with an issue. An unknown level counts as REQUIRED, the safe side.
function findingOf(value: unknown): Finding | undefined {
  if (!isRecord(value) || typeof value.issue !== 'string') return undefined;
  const level = LEVELS.find((candidate) => candidate === value.level) ?? 'REQUIRED';
  const line = typeof value.line === 'number' && Number.isInteger(value.line) ? value.line : 0;
  const briefQuote = typeof value.briefQuote === 'string' ? value.briefQuote : undefined;
  return { level, file: typeof value.file === 'string' ? value.file : '', line, issue: value.issue, fix: typeof value.fix === 'string' ? value.fix : '', briefQuote };
}

function render(finding: Finding): string {
  return `${finding.level}: ${finding.file}:${finding.line} ${finding.issue}; ${finding.fix}`;
}

const blocks = (finding: Finding) => finding.level === 'CRITICAL' || finding.level === 'REQUIRED';

// Most severe first; equal levels keep their order.
function bySeverity<T extends { level: Level }>(items: T[]): T[] {
  return [...items].sort((a, b) => LEVELS.indexOf(a.level) - LEVELS.indexOf(b.level));
}

const REJECTED_BY = (reason: string) => `REQUIRED: ${reason}`;

// The new-side line number of every added (+) line in a unified diff, by file.
export function addedLines(diff: string): Map<string, Set<number>> {
  const added = new Map<string, Set<number>>();
  let file: string | undefined;
  let oldLeft = 0;
  let newLeft = 0;
  let newLine = 0;
  for (const line of diff.split('\n')) {
    if (oldLeft > 0 || newLeft > 0) {
      if (line.startsWith('-')) oldLeft--;
      else if (line.startsWith('+')) {
        newLeft--;
        markAdded(added, file, newLine);
        newLine++;
      }
      else if (!line.startsWith('\\')) {
        oldLeft--;
        newLeft--;
        newLine++;
      }
      continue;
    }
    if (line.startsWith('+++ ')) {
      const path = line.slice(4).split('\t')[0];
      file = path === '/dev/null' ? undefined : path.replace(/^b\//, '');
      continue;
    }
    const hunk = /^@@ -\d+(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(line);
    if (!hunk) continue;
    oldLeft = hunk[1] === undefined ? 1 : Number(hunk[1]);
    newLeft = hunk[3] === undefined ? 1 : Number(hunk[3]);
    newLine = Number(hunk[2]);
  }
  return added;
}

function markAdded(added: Map<string, Set<number>>, file: string | undefined, line: number): void {
  if (file === undefined) return;
  added.set(file, (added.get(file) ?? new Set<number>()).add(line));
}

// The request content is `BRIEF:\n<brief>\n\nDIFF:\n<diff>`; without that marker there is no diff and every finding is off it.
function splitContent(content: string): { brief: string; diff: string } {
  const marker = '\n\nDIFF:\n';
  const at = content.indexOf(marker);
  return at < 0 ? { brief: content, diff: '' } : { brief: content.slice(0, at), diff: content.slice(at + marker.length) };
}

const MISSING_CLAIM = /\b(missing|undefined|not defined|never (added|created|defined)|does not exist|doesn't exist|not exist)\b/i;
const IDENTIFIER = /^[A-Za-z_$][\w$]*$/;
const COMMIT = /^[0-9a-f]{4,64}$/i;

// A blocking finding that claims a backticked name is missing, while the name exists in the reviewed commit, drops to OPTIONAL with a note saying where.
export function existenceDowngrade(finding: Finding, exists: (token: string) => string | null): Finding {
  if (!blocks(finding) || !MISSING_CLAIM.test(finding.issue)) return finding;
  for (const match of finding.issue.matchAll(/`([^`]+)`/g)) {
    const token = match[1];
    const path = exists(token);
    if (path !== null) return { ...finding, level: 'OPTIONAL', issue: `${finding.issue} (\`${token}\` exists at \`${path}\`)` };
  }
  return finding;
}

// Where `token` exists in commit `sha` of the repository at `dir`: its own path, or the first file holding the identifier; null when not found or git fails.
export function gitExists(dir: string, sha: string): (token: string) => string | null {
  const run = (args: string[]) => execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 10_000 });
  return (token) => {
    if (!COMMIT.test(sha)) return null;
    try {
      if (token.includes('/') || token.includes('.')) {
        run(['cat-file', '-e', `${sha}:${token}`]);
        return token;
      }
      if (!IDENTIFIER.test(token)) return null;
      const first = run(['grep', '-w', '-l', '-F', '-e', token, sha, '--']).split('\n')[0];
      return first ? first.slice(sha.length + 1) : null;
    } catch {
      return null;
    }
  };
}

// What one type answered, as code reads it: a blocking finding not on an added line, with no fix, or quoting words the brief does not hold, drops to OPTIONAL.
function reviewOf(type: ReviewType, entry: Record<string, unknown>, brief: string, added: Map<string, Set<number>>, exists: (token: string) => string | null): TypeReview {
  const submitted = Array.isArray(entry.findings) ? entry.findings : [];
  const findings = submitted.map(findingOf).filter((finding): finding is Finding => finding !== undefined).map((finding) => {
    if (!blocks(finding)) return finding;
    const file = finding.file.replace(/^\.\//, '');
    const onAdded = added.get(file)?.has(finding.line) ?? false;
    const quoted = finding.briefQuote === undefined || brief.includes(finding.briefQuote);
    const fixed = finding.fix.trim() !== '';
    return onAdded && quoted && fixed ? existenceDowngrade(finding, exists) : { ...finding, level: 'OPTIONAL' as const };
  });
  const kept = bySeverity(findings).slice(0, MAX_FINDINGS);
  return { type, approved: !kept.some(blocks), findings: kept.map(render) };
}

// One extra model call: the judge sees the brief, the diff and every type's findings, numbered, each type in its own fenced block.
// Code reads the verdict from the judged findings. A failed call is returned as `error` for the log; a call that never came is a plain rejection.
export async function judgeReviews(askJudge: AskJudge, content: string, reviews: TypeReview[]): Promise<Judged & { error?: string }> {
  let count = 0;
  const findings = reviews.map((review) => `## ${review.type}\n${fenced(review.type, review.findings.map((finding) => `${++count}. ${finding}`).join('\n') || 'no findings')}`).join('\n\n');
  const answer = await askJudge(`${content}\n\nFINDINGS:\n${findings}`).catch((error: unknown) => ({ error: String(error) }));
  if ('error' in answer) {
    if (answer.error.startsWith('no ')) return { approved: false, findings: REJECTED_BY(`the review judge returned ${answer.error}`) };
    return { approved: false, findings: REJECTED_BY(`the review judge failed: ${answer.error}`), error: answer.error };
  }
  const submitted = answer.args.findings;
  if (!Array.isArray(submitted)) return { approved: false, findings: REJECTED_BY('the review judge call has no findings list') };
  const kept: { index: number; level: Level; finding: Finding }[] = [];
  submitted.forEach((value, index) => {
    const finding = findingOf(value);
    if (!finding) return;
    const source = isRecord(value) ? value.source : null;
    const sourced = typeof source === 'number' && Number.isInteger(source) && source >= 1 && source <= count;
    if (sourced || finding.level === 'CRITICAL') kept.push({ index, level: finding.level, finding });
  });
  const sorted = bySeverity(kept);
  const marked = Array.isArray(answer.args.disputed) ? answer.args.disputed : [];
  const disputedKeys = new Set(sorted.filter(({ index, level }) => level === 'CRITICAL' && marked.includes(index)).map(({ finding }) => keyOf(finding)));
  const unique = collapsed(sorted);
  const text = unique.map(({ finding }) => render(finding)).join('\n') || 'no findings';
  const disputed = unique.filter(({ finding }) => disputedKeys.has(keyOf(finding))).map(({ finding }) => render(finding));
  if (disputed.length) return { approved: false, unsure: true, disputed, findings: text };
  return { approved: !unique.some(({ finding }) => blocks(finding)), findings: text };
}

// One defect, one finding: entries with the same file, line and issue keep only the first, which is the most severe.
function collapsed<T extends { finding: Finding }>(sorted: T[]): T[] {
  const seen = new Set<string>();
  return sorted.filter(({ finding }) => {
    const key = keyOf(finding);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function keyOf(finding: Finding): string {
  return JSON.stringify([finding.file, finding.line, finding.issue]);
}

// The instructions for one call: the prompts of its types, then the shared rules once; several types also get the one-entry-per-type note.
export function instructionsFor(types: ReviewType[], prompts: Record<ReviewType, string>, rules: string): string {
  if (types.length === 1) return `${prompts[types[0]]}\n\n---\n\n${rules}`;
  const sections = types.map((type) => `# Review type: ${type}\n\n${prompts[type]}`).join('\n\n---\n\n');
  return `${sections}\n\n---\n\n${rules}\n\n---\n\nYou are doing all of the review types above in one call. Give one entry in reviews per type (${types.join(', ')}), and apply only that type's instructions in its entry.`;
}

async function handle(request: IncomingMessage, response: ServerResponse, caller: string, repo: Repo, setup: Setup) {
  if (request.method !== 'POST' || request.url !== '/reviews') return reply(response, HTTP_NOT_FOUND, { error: 'POST /reviews only' });
  const { feature = '', brief = '', sha = '', types = ['code'], evidence: rawEvidence } = await readJson<ReviewRequest>(request);
  if (!FEATURE_PATTERN.test(feature) || !brief || !SHA_PATTERN.test(sha)) {
    return reply(response, HTTP_BAD_REQUEST, { error: 'needs feature, brief and a full sha' });
  }
  const wanted = parseTypes(types);
  if (typeof wanted === 'string') return reply(response, HTTP_BAD_REQUEST, { error: wanted });
  const evidence = rawEvidence === undefined ? undefined : parseEvidence(rawEvidence);
  if (typeof evidence === 'string') return reply(response, HTTP_BAD_REQUEST, { error: evidence });
  const diff = await serialized(() => diffOf(repo, sha));
  const review = await reviewWith(wanted, setup,
    (group, content, shown) => askForCall(setup.models, setup.spec, instructionsFor(group, setup.prompts, setup.rules),
      shown ? `${content}\n\n${violationsText(shown)}` : content, REVIEW_TOOL, 'reviewer', feature, shown ? screenshotsOf(shown) : []),
    (content) => askForCall(setup.models, setup.judgeSpec, setup.judgePrompt, content, JUDGE_TOOL, 'reviewer', feature, []),
    `BRIEF:\n${brief}\n\nDIFF:\n${diff}`, evidence, (error) => log('judge failed', { caller, feature, sha, error }), gitExists(repo.dir, sha));
  log('review', { caller, feature, sha, types: wanted, merge: setup.merge, ...('approved' in review ? { approved: review.approved, ...(review.judged && { judged: review.judged.approved }) } : review) });
  reply(response, HTTP_OK, review);
}

// The review of one request: every type reviewed, then, in judge mode, the judge's verdict. A reviewer-level error is answered as a rejected verdict carrying the error.
export async function reviewWith(types: ReviewType[], setup: Pick<Setup, 'merge'>, ask: Ask, askJudge: AskJudge, content: string, evidence?: Evidence, onJudgeError: (error: string) => void = () => {}, exists?: (token: string) => string | null): Promise<Review> {
  const review: Review = await reviewAll(types, ask, content, evidence, exists);
  if (setup.merge !== 'judge') return review;
  // A failed review, or a failed judge, is a review that did not run: the answer is `{ error }`, never a rejecting verdict.
  if (!('reviews' in review)) return { error: review.error };
  const { error, ...judged } = await judgeReviews(askJudge, content, review.reviews);
  if (error) {
    onJudgeError(error);
    return { error: `the review judge failed: ${error}` };
  }
  review.judged = judged;
  return review;
}

// The requested review types, or the reason they are refused.
export function parseTypes(value: unknown): ReviewType[] | string {
  const known: readonly unknown[] = REVIEW_NAMES;
  if (!Array.isArray(value) || value.length === 0 || !value.every((item) => known.includes(item))) {
    return `types must be a non-empty list of: ${REVIEW_NAMES.join(', ')}`;
  }
  return value as ReviewType[];
}

// Code and safety share one call, ui and ux share another. The combined verdict approves only when every type does.
// Only the ui and ux types see the browser evidence, so they never share a call with the others.
export async function reviewAll(types: ReviewType[], ask: Ask, content: string, evidence?: Evidence, exists: (token: string) => string | null = () => null): Promise<Review> {
  const groups = new Map<boolean, { shown?: Evidence; group: ReviewType[] }>();
  for (const type of types) {
    const browser = type === 'ui' || type === 'ux';
    const entry = groups.get(browser) ?? { shown: evidence && browser ? evidence : undefined, group: [] };
    entry.group.push(type);
    groups.set(browser, entry);
  }
  const answers = await Promise.all([...groups.values()].map(async ({ shown, group }) => ({
    group,
    answer: await (shown ? ask(group, content, shown) : ask(group, content)).catch((error: unknown) => ({ error: String(error) })),
  })));
  const { brief, diff } = splitContent(content);
  const added = addedLines(diff);
  const byType = new Map<ReviewType, TypeReview>();
  for (const { group, answer } of answers) {
    // A model that answered without the call is a rejection; a model that did not answer at all is a review that did not run.
    if ('error' in answer && !answer.error.startsWith('no ')) return { error: `the review model did not answer: ${answer.error}` };
    const reviews = 'args' in answer ? answer.args.reviews : undefined;
    for (const type of group) {
      if ('error' in answer) byType.set(type, { type, approved: false, findings: [REJECTED_BY(`reviewer returned ${answer.error}`)] });
      else {
        const entry = Array.isArray(reviews) ? reviews.find((item) => isRecord(item) && item.type === type) : undefined;
        byType.set(type, entry ? reviewOf(type, entry, brief, added, exists) : { type, approved: false, findings: [REJECTED_BY(`no review for type ${type}`)] });
      }
    }
  }
  const reviews = types.map((type) => byType.get(type) as TypeReview);
  return {
    approved: reviews.every((review) => review.approved),
    findings: reviews.flatMap((review) => review.findings.map((finding) => `[${review.type}] ${finding}`)),
    reviews,
  };
}

// The diff from where the branch left integration, so earlier features' code is not reviewed again.
async function diffOf(repo: Repo, sha: string): Promise<string> {
  const git = gitIn(repo);
  const base = await freshBase(repo);
  const diff = await git(['diff', '--no-color', `${base}...${sha}`]);
  if (diff.length <= MAX_DIFF_CHARS) return diff;
  return `${diff.slice(0, MAX_DIFF_CHARS)}\n\n[diff cut at ${MAX_DIFF_CHARS} characters of ${diff.length}]`;
}

// One working copy: concurrent fetches would fight over its lock files.
let queue: Promise<unknown> = Promise.resolve();
function serialized<T>(work: () => Promise<T>): Promise<T> {
  const run = queue.then(work);
  queue = run.catch(() => undefined);
  return run;
}
