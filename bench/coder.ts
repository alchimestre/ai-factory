// Usage, inside the orchestrator pod: node bench/coder.ts <label> <reps> <case>...
// Delivers each case's fixed brief through the coder, sandbox and judge, and prints one JSON line per run.
import { readFileSync } from 'node:fs';
import { Agent, setGlobalDispatcher } from 'undici';
import { Factory, type Peers } from '../agent/orchestrator.ts';

const TLS_DIR = '/tls';
const CASE_DIR = new URL('cases/', import.meta.url);
const USAGE_FIELDS = ['input', 'output', 'cacheRead', 'cacheWrite'] as const;

type Totals = Record<(typeof USAGE_FIELDS)[number] | 'cost', number>;
type UsageBucket = Partial<Record<(typeof USAGE_FIELDS)[number], number>> & { cost?: { total?: number } };

const [label, repsArgument, ...cases] = process.argv.slice(2);
if (!label || !repsArgument || cases.length === 0) throw new Error('usage: node bench/coder.ts <label> <reps> <case>...');
setGlobalDispatcher(new Agent({
  connect: { cert: readFileSync(`${TLS_DIR}/tls.crt`), key: readFileSync(`${TLS_DIR}/tls.key`), ca: readFileSync(`${TLS_DIR}/ca.crt`) },
  bodyTimeout: 0,
  headersTimeout: 0,
}));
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
  const before = await coderUsage();
  const started = Date.now();
  const factory = new Factory(peers, `bench-${feature}`, () => {});
  const delivery = await factory.deliver(feature, brief, caseName).catch((error) => ({ delivered: false, rounds: 0, text: `factory error: ${error}` }));
  // A thrown delivery or a judge that could not run is the factory failing, not the model; the scorer leaves these out.
  const factoryError = delivery.rounds === 0 || delivery.text.startsWith('Stopped: the judge could not check');
  const seconds = Math.round((Date.now() - started) / 1000);
  const after = await coderUsage();
  const usage = Object.fromEntries(Object.keys(after).map((key) => [key, after[key as keyof Totals] - before[key as keyof Totals]]));
  return { label, case: caseName, rep, feature, factoryError, delivered: delivery.delivered, rounds: delivery.rounds, seconds, usage, outcome: delivery.text.split('\n')[0] };
}

async function coderUsage(): Promise<Totals> {
  const response = await fetch(`${peers.coderUrl}/usage`);
  const state = (await response.json()) as { models: Record<string, UsageBucket> };
  const totals: Totals = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 };
  for (const bucket of Object.values(state.models)) {
    for (const field of USAGE_FIELDS) totals[field] += bucket[field] ?? 0;
    totals.cost += bucket.cost?.total ?? 0;
  }
  return totals;
}

function required(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is required`);
  return value;
}
