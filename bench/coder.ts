// Usage, inside the orchestrator pod: node bench/coder.ts <label> <reps> <case>...
// Delivers each case's fixed brief through the coder, sandbox and judge, and prints one JSON line per run.
// Runs go to the coder pods in CODER_URLS in parallel, one run per pod at a time, so each run's usage is its pod's.
import { readFileSync } from 'node:fs';
import { type Coder, CoderPool, codersOf } from '../agent/coder-pool.ts';
import { Factory, type Peers } from '../agent/orchestrator.ts';
import { parseReviewMerge } from '../agent/reviewer.ts';
import { required } from '../agent/service.ts';
import { spentBetween, usageOf, usePodIdentity } from './usage.ts';

const CASE_DIR = new URL('cases/', import.meta.url);

const [label, repsArgument, ...cases] = process.argv.slice(2);
if (!label || !repsArgument || cases.length === 0) throw new Error('usage: node bench/coder.ts <label> <reps> <case>...');
usePodIdentity();
const stamp = Date.now().toString(36);
const runs = Array.from({ length: Number(repsArgument) }, (_, index) => cases.map((caseName) => ({ caseName, rep: index + 1 }))).flat();
const coders = codersOf(required('CODER_URLS').split(','));
await Promise.all(coders.map(async (coder) => {
  for (let run = runs.shift(); run; run = runs.shift()) console.log(JSON.stringify(await runCase(coder, run.caseName, run.rep)));
}));

async function runCase(coder: Coder, caseName: string, rep: number) {
  const peers: Peers = {
    coders: new CoderPool([coder]),
    plannerUrl: required('PLANNER_URL'),
    reviewerUrl: required('REVIEWER_URL'),
    integratorUrl: required('INTEGRATOR_URL'),
    judgeUrl: required('JUDGE_URL'),
    launcherUrl: required('LAUNCHER_URL'),
    codeRepo: required('CODE_REPO_URL'),
    observer: new URL(required('JUDGE_URL')).hostname.split('.')[0],
    reviewMerge: parseReviewMerge(process.env.REVIEW_MERGE),
  };
  const brief = readFileSync(new URL(`${caseName}/brief.md`, CASE_DIR), 'utf8');
  const feature = `${caseName}-${stamp}-${rep}`;
  const before = await usageOf(coder.url);
  const started = Date.now();
  const factory = new Factory(peers, `bench-${feature}`, () => {});
  const delivery = await factory.deliver(feature, brief, caseName).catch((error) => ({ delivered: false, rounds: 0, text: `factory error: ${error}` }));
  // A thrown delivery or a judge that could not run is the factory failing, not the model; the scorer leaves these out.
  const factoryError = delivery.rounds === 0 || delivery.text.startsWith('Stopped: the judge could not check');
  const seconds = Math.round((Date.now() - started) / 1000);
  const usage = spentBetween(before, await usageOf(coder.url));
  return { label, case: caseName, rep, feature, factoryError, delivered: delivery.delivered, rounds: delivery.rounds, seconds, usage, outcome: delivery.text };
}
