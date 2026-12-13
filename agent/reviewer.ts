import { mkdirSync, readFileSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { askModel } from './advisor.ts';
import { FEATURE_PATTERN } from './coder.ts';
import { freshBase, gitIn, type Repo } from './integrator.ts';
import { factoryModels, type ModelSpec, parseModelSpec } from './model.ts';
import { type Evidence, parseEvidence, screenshotsOf, violationsText } from './evidence.ts';
import { HTTP_BAD_REQUEST, HTTP_NOT_FOUND, HTTP_OK, logger, readJson, reply, required, serveCallers, DATA_DIR, PROMPT_DIR } from './service.ts';

export const REVIEW_TYPES = ['code', 'ux', 'ui', 'safety'] as const;
export type ReviewType = typeof REVIEW_TYPES[number];

const PORT = 8443;
const WORK_DIR = `${DATA_DIR}/review`;
const MAX_DIFF_CHARS = 120_000;
const SHA_PATTERN = /^[0-9a-f]{40}$/;
// Models add bullets, numbers or bold around the label; missing one would approve a blocking finding.
const BLOCKING = /^[\s*\-\d.)#]*(CRITICAL|REQUIRED)\**:/im;

type ReviewRequest = { feature: string; brief: string; sha: string; types: unknown; evidence?: unknown };
type TypeReview = { type: ReviewType; approved: boolean; findings: string[] };
export const REVIEW_MERGES = ['advisory', 'judge'] as const;
export type ReviewMerge = typeof REVIEW_MERGES[number];
export type Judged = { approved: boolean; findings: string; unsure?: true; disputed?: string[] };
export type Review = { approved: boolean; findings: string[]; reviews: TypeReview[]; merge?: ReviewMerge; judged?: Judged } | { error: string; merge?: ReviewMerge; judged?: Judged };
type AskJudge = (content: string) => Promise<{ text: string } | { error: string }>;
// One model call: the spec of the model, the types it answers together, and the content to review; evidence only for ui and ux.
type Ask = (spec: string, types: ReviewType[], content: string, evidence?: Evidence) => Promise<{ text: string } | { error: string }>;
type Setup = { specOf: (type: ReviewType) => string; models: Map<string, ModelSpec>; prompts: Record<ReviewType, string>; merge: ReviewMerge; judgeSpec: string; judgePrompt: string };

const podName = process.env.POD_NAME ?? '';
const log = logger(podName.replace(/-\d+$/, ''));

if (import.meta.main) main();

function main(): void {
  const repo: Repo = { dir: WORK_DIR, url: required('CODE_REPO_URL'), podName };
  const defaultSpec = required('MODEL');
  const overrides = parseReviewModels(process.env.REVIEW_MODELS);
  const specOf = (type: ReviewType) => overrides[type] ?? defaultSpec;
  const merge = parseReviewMerge(process.env.REVIEW_MERGE);
  const judgeSpec = process.env.REVIEW_JUDGE_MODEL || defaultSpec;
  const models = new Map([defaultSpec, judgeSpec, ...Object.values(overrides)].map((spec) => [spec, parseModelSpec(spec)]));
  const judgePrompt = readFileSync(`${PROMPT_DIR}/review-judge.md`, 'utf8');
  const prompts = Object.fromEntries(REVIEW_TYPES.map((type) => [type, readFileSync(`${PROMPT_DIR}/reviewer-${type}.md`, 'utf8')])) as Record<ReviewType, string>;
  mkdirSync(WORK_DIR, { recursive: true });
  serveCallers(PORT, required('CALLERS').split(','), (request, response, caller) => handle(request, response, caller, repo, { specOf, models, prompts, merge, judgeSpec, judgePrompt }),
    () => log('started', { port: PORT, model: defaultSpec, overrides, merge, judgeSpec }));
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

// One extra model call: the judge sees the brief, the diff and every type's findings, each type in its own fenced block. Only a closing APPROVE approves;
// a failed call or an answer with no verdict does not, and the reason is returned as `error` for the log.
export async function judgeReviews(askJudge: AskJudge, content: string, reviews: TypeReview[]): Promise<Judged & { error?: string }> {
  const findings = reviews.map((review) => `## ${review.type}\n${fenced(review.type, review.findings.join('\n') || 'no findings')}`).join('\n\n');
  const answer = await askJudge(`${content}\n\nFINDINGS:\n${findings}`).catch((error: unknown) => ({ error: String(error) }));
  if ('error' in answer) return { approved: false, findings: `REQUEST CHANGES: the review judge failed: ${answer.error}`, error: answer.error };
  const text = answer.text.trim();
  const verdict = text.split('\n').at(-1)?.replace(/[*_`#\s]/g, '').toUpperCase();
  if (verdict === 'APPROVE') return { approved: true, findings: text };
  if (verdict === 'REQUESTCHANGES') return { approved: false, findings: text };
  if (verdict === 'UNSURE') {
    const disputed = disputedLines(text);
    if (disputed.length) return { approved: false, unsure: true, disputed, findings: text };
    const missing = 'the review judge answered UNSURE without findings under "## Disputed"';
    return { approved: false, findings: `${text}\n\nREQUEST CHANGES: ${missing}`, error: missing };
  }
  const error = 'the review judge answer ends with neither APPROVE nor REQUEST CHANGES';
  return { approved: false, findings: `${text}\n\nREQUEST CHANGES: ${error}`, error };
}

// The non-empty lines under the `## Disputed` heading, up to the next heading or the closing verdict line.
function disputedLines(text: string): string[] {
  const lines = text.split('\n').slice(0, -1);
  const start = lines.findIndex((line) => /^\s*#{1,6}\s*\**\s*disputed\s*\**\s*:?\s*$/i.test(line));
  if (start < 0) return [];
  const rest = lines.slice(start + 1);
  const end = rest.findIndex((line) => /^\s*#{1,6}\s/.test(line));
  return (end < 0 ? rest : rest.slice(0, end)).map((line) => line.trim()).filter(Boolean);
}

// REVIEW_MODELS: a JSON object of model specs by review type; absent means every type uses the default model.
export function parseReviewModels(raw: string | undefined): Partial<Record<ReviewType, string>> {
  if (raw === undefined) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error(`REVIEW_MODELS is not valid JSON: ${raw}`);
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) throw new Error('REVIEW_MODELS must be a JSON object of model specs by review type');
  const known: readonly string[] = REVIEW_TYPES;
  for (const [type, spec] of Object.entries(parsed)) {
    if (!known.includes(type)) throw new Error(`REVIEW_MODELS has unknown review type ${type}; expected one of: ${REVIEW_TYPES.join(', ')}`);
    if (typeof spec !== 'string' || !spec) throw new Error(`REVIEW_MODELS entry ${type} must be a model spec string`);
  }
  return parsed as Partial<Record<ReviewType, string>>;
}

// The instructions for one call: a single type's prompt as is, several types' prompts with the sectioned reply format.
export function instructionsFor(types: ReviewType[], prompts: Record<ReviewType, string>): string {
  if (types.length === 1) return prompts[types[0]];
  const sections = types.map((type) => `# Review type: ${type}\n\n${prompts[type]}`).join('\n\n---\n\n');
  return `${sections}\n\n---\n\nYou are doing all of the review types above in one reply. Reply with one section per type, in this order: ${types.map((type) => `"## ${type}"`).join(', ')}. Start each section with its heading line "## <type>" alone on a line, apply only that type's instructions in it, and end each section with its own final line, APPROVE or REQUEST CHANGES.`;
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
  const models = factoryModels();
  const review = await reviewWith(wanted, setup,
    (spec, group, content, shown) => askModel(models, setup.models.get(spec) as ModelSpec, instructionsFor(group, setup.prompts),
      shown ? `${content}\n\n${violationsText(shown)}` : content, 'reviewer', feature, shown ? screenshotsOf(shown) : []),
    (content) => askModel(models, setup.models.get(setup.judgeSpec) as ModelSpec, setup.judgePrompt, content, 'reviewer', feature, []),
    `BRIEF:\n${brief}\n\nDIFF:\n${diff}`, evidence, (error) => log('judge failed', { caller, feature, sha, error }));
  log('review', { caller, feature, sha, types: wanted, merge: setup.merge, ...('approved' in review ? { approved: review.approved, ...(review.judged && { judged: review.judged.approved }) } : review) });
  reply(response, HTTP_OK, review);
}

// The review of one request: every type reviewed, then, in judge mode, the judge's verdict. A reviewer-level error is answered as a rejected verdict carrying the error.
export async function reviewWith(types: ReviewType[], setup: Pick<Setup, 'specOf' | 'merge'>, ask: Ask, askJudge: AskJudge, content: string, evidence?: Evidence, onJudgeError: (error: string) => void = () => {}): Promise<Review> {
  const review: Review = { ...(await reviewAll(types, setup.specOf, ask, content, evidence)), merge: setup.merge };
  if (setup.merge !== 'judge') return review;
  if (!('reviews' in review)) return { ...review, judged: { approved: false, findings: `REQUEST CHANGES: the review failed: ${review.error}` } };
  const { error, ...judged } = await judgeReviews(askJudge, content, review.reviews);
  if (error) onJudgeError(error);
  review.judged = judged;
  return review;
}

// The requested review types, or the reason they are refused.
export function parseTypes(value: unknown): ReviewType[] | string {
  const known: readonly unknown[] = REVIEW_TYPES;
  if (!Array.isArray(value) || value.length === 0 || !value.every((item) => known.includes(item))) {
    return `types must be a non-empty list of: ${REVIEW_TYPES.join(', ')}`;
  }
  return value as ReviewType[];
}

// One model call per distinct model, answering all the types that resolve to it; the combined verdict approves only when every type does.
// Only the ui and ux types see the evidence, so they never share a call with the others.
export async function reviewAll(types: ReviewType[], specOf: (type: ReviewType) => string, ask: Ask, content: string, evidence?: Evidence): Promise<Review> {
  const groups = new Map<string, { spec: string; shown?: Evidence; group: ReviewType[] }>();
  for (const type of types) {
    const shown = evidence && (type === 'ui' || type === 'ux') ? evidence : undefined;
    const key = `${specOf(type)}${shown ? '\u0000evidence' : ''}`;
    const entry = groups.get(key) ?? { spec: specOf(type), shown, group: [] };
    entry.group.push(type);
    groups.set(key, entry);
  }
  const answers = await Promise.all([...groups.values()].map(async ({ spec, shown, group }) => ({
    group,
    answer: await (shown ? ask(spec, group, content, shown) : ask(spec, group, content)).catch((error: unknown) => ({ error: String(error) })),
  })));
  const byType = new Map<ReviewType, TypeReview>();
  for (const { group, answer } of answers) {
    if ('error' in answer) return { error: `the review model did not answer: ${answer.error}` };
    if (group.length === 1) {
      const { approved, findings } = verdictOf(answer.text);
      byType.set(group[0], { type: group[0], approved, findings: findings.split('\n').filter((line) => line.trim()) });
    } else {
      for (const review of sectionReviews(group, answer.text)) byType.set(review.type, review);
    }
  }
  const reviews = types.map((type) => byType.get(type) as TypeReview);
  return {
    approved: reviews.every((review) => review.approved),
    findings: reviews.flatMap((review) => review.findings.map((finding) => `[${review.type}] ${finding}`)),
    reviews,
  };
}

// Splits a grouped reply on its `## <type>` headings. A type with no section, or whose section does not end in a verdict line, is not approved.
export function sectionReviews(types: ReviewType[], text: string): TypeReview[] {
  const sections = new Map<string, string[]>();
  let current: string[] | undefined;
  for (const line of text.split('\n')) {
    const heading = /^\s*#{1,6}\s*\**\s*(\w+)\s*\**\s*$/.exec(line)?.[1].toLowerCase();
    if (heading && (types as string[]).includes(heading)) {
      current = [];
      sections.set(heading, current);
    } else current?.push(line);
  }
  return types.map((type) => {
    const lines = sections.get(type)?.join('\n').trim().split('\n').filter((line) => line.trim());
    if (!lines?.length) return { type, approved: false, findings: [`REQUEST CHANGES: the reply has no "## ${type}" section`] };
    const verdict = lines.at(-1)?.replace(/[*_`#\s]/g, '').toUpperCase();
    if (verdict === 'APPROVE') return { type, approved: true, findings: lines };
    if (verdict === 'REQUESTCHANGES') return { type, approved: false, findings: lines };
    return { type, approved: false, findings: [...lines, `REQUEST CHANGES: the "## ${type}" section has no APPROVE or REQUEST CHANGES line`] };
  });
}

// The closing verdict line wins: a reviewer may raise a finding, then withdraw it, and still approve.
export function verdictOf(text: string): { approved: boolean; findings: string } {
  const findings = text.trim();
  const verdict = findings.split('\n').at(-1)?.replace(/[*_`#\s]/g, '').toUpperCase();
  if (verdict === 'APPROVE') return { approved: true, findings };
  if (verdict === 'REQUESTCHANGES') return { approved: false, findings };
  return { approved: !BLOCKING.test(findings), findings };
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
