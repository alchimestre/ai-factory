// Usage: node bench/score.ts <results.jsonl>
// Prints one Markdown row per label: delivery rate, first-round rate, rounds, time and coder spend, over runs the factory completed.
import { COST_DECIMALS, mean, PERCENT, readJsonl, upperMedian } from './stats.ts';

type Run = { label: string; factoryError?: boolean; delivered: boolean; rounds: number; seconds: number; usage: { output: number; cost: number } };

const runs = readJsonl<Run>(process.argv[2]);
console.log('| Coder | Runs | Factory errors | Delivered | First round | Mean rounds | Median s | Mean output tokens | Mean cost $ |');
console.log('|---|---|---|---|---|---|---|---|---|');
for (const [label, all] of Map.groupBy(runs, (run) => run.label)) {
  const group = all.filter((run) => !run.factoryError);
  if (group.length === 0) {
    console.log(`| ${label} | 0 | ${all.length} | | | | | | |`);
    continue;
  }
  const delivered = group.filter((run) => run.delivered);
  const firstRound = delivered.filter((run) => run.rounds === 1);
  const cells = [
    label,
    group.length,
    all.length - group.length,
    `${Math.round((delivered.length / group.length) * PERCENT)}%`,
    `${Math.round((firstRound.length / group.length) * PERCENT)}%`,
    mean(group.map((run) => run.rounds)).toFixed(1),
    upperMedian(group.map((run) => run.seconds)),
    Math.round(mean(group.map((run) => run.usage.output))),
    mean(group.map((run) => run.usage.cost)).toFixed(COST_DECIMALS),
  ];
  console.log(`| ${cells.join(' | ')} |`);
}
