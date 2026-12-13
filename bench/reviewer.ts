// Usage: node bench/reviewer.ts <label> <reps> --model <provider/model[:thinking]> [--types code,ux,ui,safety] [--cases a,b]
// Runs the seeded cases in bench/review-cases through reviewAll in-process and prints one JSON line per (case, rep, type).
// Provider keys come from the repository's .env, as in deploy/local.ts. Score the output with bench/score-reviewer.ts.
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { parseArgs, parseEnv } from 'node:util';
import { fileURLToPath } from 'node:url';
import { instructionsFor, REVIEW_TYPES, reviewAll, type ReviewType } from '../agent/reviewer.ts';
import { factoryModels, type ModelSpec, parseModelSpec } from '../agent/model.ts';
import { usageOf } from '../agent/telemetry.ts';
import type { Models } from '@earendil-works/pi-ai';

export type Expected = { type: ReviewType | null; file: string; line: number; defect: string };
export type TypeVerdict = { approved: boolean; findings: string[] };
export type Completion = { text: string; cost: number } | { error: string; cost: number };
export type Deps = {
  reviewAll: typeof reviewAll;
  complete: (spec: ModelSpec, instructions: string, content: string) => Promise<Completion>;
};

export const CASE_DIR = fileURLToPath(new URL('review-cases/', import.meta.url));
const REPO_ROOT = new URL('..', import.meta.url);
const PROMPT_DIR = new URL('agent/prompts/', REPO_ROOT);
const MAX_IN_FLIGHT = 8;
const LINE_TOLERANCE = 3;
const USAGE = 'usage: node bench/reviewer.ts <label> <reps> --model <provider/model[:thinking]> [--types code,ux,ui,safety] [--cases a,b]';

// A finding line that blocks: it starts (after list or emphasis marks) with CRITICAL or REQUIRED.
const BLOCKING_LINE = /^[\s*\-\d.)#`]*(CRITICAL|REQUIRED)\b/;

export class UsageError extends Error {}

// True when a CRITICAL or REQUIRED finding line names `file` at a line within ±3 of `line`.
export function findingNames(findings: string[], file: string, line: number): boolean {
  if (!file) return false;
  const escaped = file.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const location = new RegExp(`(?:^|[^\\w./-])${escaped}:(\\d+)`, 'g');
  return findings.some((finding) => BLOCKING_LINE.test(finding)
    && [...finding.matchAll(location)].some((match) => Math.abs(Number(match[1]) - line) <= LINE_TOLERANCE));
}

export function isCaught(expected: Expected, type: ReviewType, review: TypeVerdict): boolean {
  return expected.type === type && !review.approved && findingNames(review.findings, expected.file, expected.line);
}

export function isFalseBlock(expected: Expected, type: ReviewType, review: TypeVerdict): boolean {
  return expected.type !== type && !review.approved;
}

export function readExpected(caseName: string): Expected {
  return JSON.parse(readFileSync(`${CASE_DIR}${caseName}/expected.json`, 'utf8')) as Expected;
}

type Options = { label: string; reps: number; model: string; types: ReviewType[]; cases: string[] };

export function parseOptions(argv: string[]): Options {
  let parsed;
  try {
    parsed = parseArgs({ args: argv, allowPositionals: true, options: { model: { type: 'string' }, types: { type: 'string' }, cases: { type: 'string' } } });
  } catch (error) {
    throw new UsageError(String(error instanceof Error ? error.message : error));
  }
  const [label, repsText, ...extra] = parsed.positionals;
  const { model, types, cases } = parsed.values;
  if (!label || !repsText || !model || extra.length > 0) throw new UsageError('needs <label>, <reps> and --model');
  if (!/^[1-9]\d*$/.test(repsText)) throw new UsageError(`reps must be a positive integer, got ${repsText}`);
  try {
    parseModelSpec(model);
  } catch (error) {
    throw new UsageError(String(error instanceof Error ? error.message : error));
  }
  const known: readonly string[] = REVIEW_TYPES;
  const chosen = types === undefined ? [...REVIEW_TYPES] : types.split(',');
  const unknownType = chosen.find((type) => !known.includes(type));
  if (unknownType !== undefined || chosen.length === 0) throw new UsageError(`unknown type ${unknownType ?? ''}; expected: ${REVIEW_TYPES.join(', ')}`);
  if (!existsSync(CASE_DIR)) throw new UsageError(`missing case directory ${CASE_DIR}`);
  const available = readdirSync(CASE_DIR, { withFileTypes: true }).filter((entry) => entry.isDirectory()).map((entry) => entry.name).sort();
  const wanted = cases === undefined ? available : cases.split(',');
  const unknownCase = wanted.find((name) => !available.includes(name));
  if (unknownCase !== undefined || wanted.length === 0) throw new UsageError(`unknown case ${unknownCase ?? ''}`);
  return { label, reps: Number(repsText), model, types: chosen as ReviewType[], cases: wanted };
}

export async function runBench(argv: string[], deps: Deps, out: (line: string) => void = console.log): Promise<void> {
  const { label, reps, model, types, cases } = parseOptions(argv);
  const spec = parseModelSpec(model);
  const prompts = Object.fromEntries(REVIEW_TYPES.map((type) => [type, readFileSync(new URL(`reviewer-${type}.md`, PROMPT_DIR), 'utf8')])) as Record<ReviewType, string>;
  const contents = new Map(cases.map((name) => {
    const brief = readFileSync(`${CASE_DIR}${name}/brief.md`, 'utf8');
    const diff = readFileSync(`${CASE_DIR}${name}/diff.patch`, 'utf8');
    return [name, { expected: readExpected(name), content: `BRIEF:\n${brief}\n\nDIFF:\n${diff}` }] as const;
  }));
  const queue = cases.flatMap((name) => Array.from({ length: reps }, (_, index) => ({ name, rep: index + 1 })));

  async function runOne({ name, rep }: { name: string; rep: number }): Promise<void> {
    const { expected, content } = contents.get(name) as { expected: Expected; content: string };
    let cost = 0;
    const started = Date.now();
    const review = await deps.reviewAll(types, () => model, async (_spec, group, text) => {
      const answer = await deps.complete(spec, instructionsFor(group, prompts), text);
      cost += answer.cost;
      return 'error' in answer ? { error: answer.error } : { text: answer.text };
    }, content);
    const seconds = (Date.now() - started) / 1000;
    if ('error' in review) {
      console.error(`${name} rep ${rep}: ${review.error}`);
      process.exitCode = 1;
      return;
    }
    for (const type of types) {
      const verdict = review.reviews.find((entry) => entry.type === type);
      if (!verdict) continue;
      out(JSON.stringify({
        label, case: name, rep, type, model,
        caught: isCaught(expected, type, verdict),
        falseBlock: isFalseBlock(expected, type, verdict),
        seconds, cost,
      }));
    }
  }

  await Promise.all(Array.from({ length: Math.min(MAX_IN_FLIGHT, queue.length) }, async () => {
    for (let run = queue.shift(); run; run = queue.shift()) await runOne(run);
  }));
}

let models: Models | undefined;
async function complete(spec: ModelSpec, instructions: string, content: string): Promise<Completion> {
  models ??= factoryModels();
  const model = models.getModel(spec.provider, spec.modelId);
  if (!model) throw new Error(`no model ${spec.provider}/${spec.modelId}`);
  const reasoning = spec.thinkingLevel === 'off' ? undefined : spec.thinkingLevel;
  const answer = await models.completeSimple(model, { systemPrompt: instructions, messages: [{ role: 'user', content, timestamp: Date.now() }] }, { reasoning });
  const text = answer.content.filter((block) => block.type === 'text').map((block) => block.text).join('');
  const cost = usageOf(answer.usage).cost;
  if (answer.stopReason === 'error' || !text) return { error: answer.errorMessage ?? answer.stopReason, cost };
  return { text, cost };
}

if (import.meta.main) {
  const envFile = new URL('.env', REPO_ROOT);
  if (existsSync(envFile)) {
    for (const [key, value] of Object.entries(parseEnv(readFileSync(envFile, 'utf8')))) if (value !== undefined) process.env[key] = value;
  }
  try {
    await runBench(process.argv.slice(2), { reviewAll, complete });
  } catch (error) {
    if (!(error instanceof UsageError)) throw error;
    console.error(`${error.message}\n${USAGE}`);
    process.exitCode = 1;
  }
}
