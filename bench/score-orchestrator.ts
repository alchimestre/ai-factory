// Usage: node bench/score-orchestrator.ts <results.jsonl>
// Prints one Markdown row per orchestrator and planner model pair: features delivered, coder rounds, time, orchestrator and planner spend.
import { readFileSync } from 'node:fs';

type Run = { label: string; features: number; delivered: number; rounds: number; factoryErrors: number; seconds: number; usage: { output: number; cost: number }; plannerUsage?: { output: number; cost: number } };

const PERCENT = 100;
const COST_DECIMALS = 3;

const runs = readFileSync(process.argv[2], 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line) as Run);
console.log('| Factory, orchestrator, planner | Runs | Features delivered | Coder rounds per delivered feature | Factory errors | Median s | Mean output tokens | Mean cost $ | Mean planner cost $ |');
console.log('|---|---|---|---|---|---|---|---|---|');
for (const [label, group] of Map.groupBy(runs, (run) => run.label)) {
  const delivered = sum(group.map((run) => run.delivered));
  const cells = [
    label,
    group.length,
    `${delivered}/${sum(group.map((run) => run.features))} (${Math.round((delivered / sum(group.map((run) => run.features))) * PERCENT)}%)`,
    delivered ? (sum(group.map((run) => run.rounds)) / delivered).toFixed(1) : '',
    sum(group.map((run) => run.factoryErrors)),
    median(group.map((run) => run.seconds)),
    Math.round(sum(group.map((run) => run.usage.output)) / group.length),
    (sum(group.map((run) => run.usage.cost)) / group.length).toFixed(COST_DECIMALS),
    (sum(group.map((run) => run.plannerUsage?.cost ?? 0)) / group.length).toFixed(COST_DECIMALS),
  ];
  console.log(`| ${cells.join(' | ')} |`);
}

function sum(values: number[]): number {
  return values.reduce((total, value) => total + value, 0);
}

function median(values: number[]): number {
  const sorted = [...values].sort((left, right) => left - right);
  return sorted[Math.floor(sorted.length / 2)];
}
