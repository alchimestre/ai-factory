// Usage: node bench/score-orchestrator.ts <results.jsonl>
// Prints one Markdown row per orchestrator and planner model pair: features delivered, coder rounds, time, orchestrator and planner spend.
import { COST_DECIMALS, PERCENT, readJsonl, upperMedian } from './stats.ts';

type Run = { label: string; features: number; delivered: number; rounds: number; factoryErrors: number; seconds: number; usage: { output: number; cost: number }; plannerUsage?: { output: number; cost: number } };

const runs = readJsonl<Run>(process.argv[2]);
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
    upperMedian(group.map((run) => run.seconds)),
    Math.round(sum(group.map((run) => run.usage.output)) / group.length),
    (sum(group.map((run) => run.usage.cost)) / group.length).toFixed(COST_DECIMALS),
    (sum(group.map((run) => run.plannerUsage?.cost ?? 0)) / group.length).toFixed(COST_DECIMALS),
  ];
  console.log(`| ${cells.join(' | ')} |`);
}

function sum(values: number[]): number {
  return values.reduce((total, value) => total + value, 0);
}
