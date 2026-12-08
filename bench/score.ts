// Usage: node bench/score.ts <results.jsonl>
// Prints one Markdown row per label: delivery rate, first-round rate, rounds, time and coder spend.
import { readFileSync } from 'node:fs';

type Run = { label: string; delivered: boolean; rounds: number; seconds: number; usage: { output: number; cost: number } };

const PERCENT = 100;
const COST_DECIMALS = 3;

const runs = readFileSync(process.argv[2], 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line) as Run);
console.log('| Coder | Runs | Delivered | First round | Mean rounds | Median s | Mean output tokens | Mean cost $ |');
console.log('|---|---|---|---|---|---|---|---|');
for (const [label, group] of Map.groupBy(runs, (run) => run.label)) {
  const delivered = group.filter((run) => run.delivered);
  const firstRound = delivered.filter((run) => run.rounds === 1);
  const cells = [
    label,
    group.length,
    `${Math.round((delivered.length / group.length) * PERCENT)}%`,
    `${Math.round((firstRound.length / group.length) * PERCENT)}%`,
    mean(group.map((run) => run.rounds)).toFixed(1),
    median(group.map((run) => run.seconds)),
    Math.round(mean(group.map((run) => run.usage.output))),
    mean(group.map((run) => run.usage.cost)).toFixed(COST_DECIMALS),
  ];
  console.log(`| ${cells.join(' | ')} |`);
}

function mean(values: number[]): number {
  return values.reduce((sum, value) => sum + value, 0) / values.length;
}

function median(values: number[]): number {
  const sorted = [...values].sort((left, right) => left - right);
  return sorted[Math.floor(sorted.length / 2)];
}
