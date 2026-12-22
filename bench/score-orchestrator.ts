// Usage: node bench/score-orchestrator.ts <results.jsonl>
// Prints one Markdown row per orchestrator and planner model pair: features delivered, coder rounds, time, orchestrator and planner spend.
import { COST_DECIMALS, PERCENT, readJsonl, upperMedian } from './stats.ts';

type Run = { label: string; features: number; delivered: number; rounds: number; factoryErrors: number; seconds: number | null; usage: { output: number; cost: number } | null; plannerUsage?: { output: number; cost: number } | null };

const runs = readJsonl<Run>(process.argv[2]);
console.log('| Factory, orchestrator, planner | Runs | Features delivered | Coder rounds per delivered feature | Factory errors | Median s | Mean output tokens | Mean cost $ | Mean planner cost $ |');
console.log('|---|---|---|---|---|---|---|---|---|');
for (const [label, group] of Map.groupBy(runs, (run) => run.label)) {
  const delivered = sum(group.map((run) => run.delivered));
  // Records of failed operator calls have null seconds and usage: they count as runs but are not measured.
  const seconds = group.flatMap((run) => (run.seconds === null ? [] : [run.seconds]));
  const measured = group.flatMap((run) => (run.usage === null ? [] : [{ usage: run.usage, plannerUsage: run.plannerUsage }]));
  const cells = [
    label,
    group.length,
    `${delivered}/${sum(group.map((run) => run.features))} (${Math.round((delivered / sum(group.map((run) => run.features))) * PERCENT)}%)`,
    delivered ? (sum(group.map((run) => run.rounds)) / delivered).toFixed(1) : '',
    sum(group.map((run) => run.factoryErrors)),
    seconds.length ? upperMedian(seconds) : '',
    measured.length ? Math.round(sum(measured.map((run) => run.usage.output)) / measured.length) : '',
    measured.length ? (sum(measured.map((run) => run.usage.cost)) / measured.length).toFixed(COST_DECIMALS) : '',
    measured.length ? (sum(measured.map((run) => run.plannerUsage?.cost ?? 0)) / measured.length).toFixed(COST_DECIMALS) : '',
  ];
  console.log(`| ${cells.join(' | ')} |`);
}

function sum(values: number[]): number {
  return values.reduce((total, value) => total + value, 0);
}
