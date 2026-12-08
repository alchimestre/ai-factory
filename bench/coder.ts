// Usage, inside the orchestrator pod: node bench/coder.ts <label> <reps> <case>...
// Delivers each case's fixed brief through the coder, sandbox and judge, and prints one JSON line per run.
import { readFileSync } from 'node:fs';
import { Factory, type Peers } from '../agent/orchestrator.ts';
import { spentBetween, usageOf, usePodIdentity } from './usage.ts';

const CASE_DIR = new URL('cases/', import.meta.url);

const [label, repsArgument, ...cases] = process.argv.slice(2);
if (!label || !repsArgument || cases.length === 0) throw new Error('usage: node bench/coder.ts <label> <reps> <case>...');
usePodIdentity();
const peers: Peers = {
  coderUrl: required('CODER_URL'),
  judgeUrl: required('JUDGE_URL'),
  launcherUrl: required('LAUNCHER_URL'),
  observer: new URL(required('JUDGE_URL')).hostname.split('.')[0],
};
const stamp = Date.now().toString(36);

for (let rep = 1; rep <= Number(repsArgument); rep++) {
  for (const caseName of cases) console.log(JSON.stringify(await runCase(caseName, rep)));
}

async function runCase(caseName: string, rep: number) {
  const brief = readFileSync(new URL(`${caseName}/brief.md`, CASE_DIR), 'utf8');
  const feature = `${caseName}-${stamp}-${rep}`;
  const before = await usageOf(peers.coderUrl);
  const started = Date.now();
  const factory = new Factory(peers, `bench-${feature}`, () => {});
  const delivery = await factory.deliver(feature, brief, caseName).catch((error) => ({ delivered: false, rounds: 0, text: `factory error: ${error}` }));
  // A thrown delivery or a judge that could not run is the factory failing, not the model; the scorer leaves these out.
  const factoryError = delivery.rounds === 0 || delivery.text.startsWith('Stopped: the judge could not check');
  const seconds = Math.round((Date.now() - started) / 1000);
  const usage = spentBetween(before, await usageOf(peers.coderUrl));
  return { label, case: caseName, rep, feature, factoryError, delivered: delivery.delivered, rounds: delivery.rounds, seconds, usage, outcome: delivery.text.split('\n')[0] };
}

function required(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is required`);
  return value;
}
