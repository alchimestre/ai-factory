// Usage: node bench/score-reviewer.ts <file.jsonl>...
// Prints one Markdown row per (type, model): runs, recall on defect runs, false-block rate on the others, median time and mean cost.
import { readFileSync } from 'node:fs';
import { type Expected, readExpected } from './reviewer.ts';

export type Run = { case: string; type: string; model: string; caught: boolean; falseBlock: boolean; seconds: number; cost: number };

export type MergeRun = { case: string; merge: string; model: string; judgeModel: string; blocked: boolean; caught: boolean; cleanBlock: boolean; seconds: number; cost: number };

const PERCENT = 100;
const COST_DECIMALS = 3;
const SECONDS_DECIMALS = 1;

export function scoreTable(runs: Run[], expectedOf: (name: string) => Expected = readExpected): string {
  const rows = ['| Type | Model | Runs | Recall | False-block rate | Median s | Mean cost $ |', '|---|---|---|---|---|---|---|'];
  const groups = [...Map.groupBy(runs, (run) => `${run.type}\t${run.model}`)].sort(([left], [right]) => left.localeCompare(right));
  for (const [key, group] of groups) {
    const [type, model] = key.split('\t');
    const defect = group.filter((run) => expectedOf(run.case).type === run.type);
    const other = group.filter((run) => expectedOf(run.case).type !== run.type);
    const cells = [
      type,
      model,
      group.length,
      rate(defect.filter((run) => run.caught).length, defect.length),
      rate(other.filter((run) => run.falseBlock).length, other.length),
      median(group.map((run) => run.seconds)).toFixed(SECONDS_DECIMALS),
      mean(group.map((run) => run.cost)).toFixed(COST_DECIMALS),
    ];
    rows.push(`| ${cells.join(' | ')} |`);
  }
  return rows.join('\n');
}

// Splits JSONL text into per-type runs and merge runs (lines with a `merge` field); malformed lines are skipped.
export function parseRuns(text: string): { runs: Run[]; merges: MergeRun[] } {
  const runs: Run[] = [];
  const merges: MergeRun[] = [];
  for (const line of text.split('\n').filter(Boolean)) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      continue;
    }
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) continue;
    if ('merge' in parsed) merges.push(parsed as MergeRun);
    else runs.push(parsed as Run);
  }
  return { runs, merges };
}

export function mergeTable(runs: MergeRun[], expectedOf: (name: string) => Expected = readExpected): string {
  const rows = ['| Merge | Model | Judge model | Runs | Recall | Clean-block rate | Median s | Mean cost $ |', '|---|---|---|---|---|---|---|---|'];
  const groups = [...Map.groupBy(runs, (run) => `${run.merge}\t${run.model}\t${run.judgeModel}`)].sort(([left], [right]) => left.localeCompare(right));
  for (const [key, group] of groups) {
    const defect = group.filter((run) => expectedOf(run.case).type !== null);
    const clean = group.filter((run) => expectedOf(run.case).type === null);
    const cells = [
      ...key.split('\t'),
      group.length,
      rate(defect.filter((run) => run.caught).length, defect.length),
      rate(clean.filter((run) => run.cleanBlock).length, clean.length),
      median(group.map((run) => run.seconds)).toFixed(SECONDS_DECIMALS),
      mean(group.map((run) => run.cost)).toFixed(COST_DECIMALS),
    ];
    rows.push(`| ${cells.join(' | ')} |`);
  }
  return rows.join('\n');
}

function rate(count: number, total: number): string {
  return total === 0 ? '-' : `${Math.round((count / total) * PERCENT)}%`;
}

function mean(values: number[]): number {
  return values.reduce((sum, value) => sum + value, 0) / values.length;
}

export function median(values: number[]): number {
  const sorted = [...values].sort((left, right) => left - right);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0 ? (sorted[middle - 1] + sorted[middle]) / 2 : sorted[middle];
}

if (import.meta.main) {
  const files = process.argv.slice(2);
  if (files.length === 0) {
    console.error('usage: node bench/score-reviewer.ts <file.jsonl>...');
    process.exit(1);
  }
  try {
    const parsed = files.map((file) => parseRuns(readFileSync(file, 'utf8')));
    console.log(scoreTable(parsed.flatMap((entry) => entry.runs)));
    const merges = parsed.flatMap((entry) => entry.merges);
    if (merges.length > 0) console.log(`\n${mergeTable(merges)}`);
  } catch (error) {
    console.error(`cannot score: ${error instanceof Error ? error.message : error}`);
    process.exit(1);
  }
}
