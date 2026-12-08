import { readFileSync } from 'node:fs';
import { TLS_DIR } from '../agent/service.ts';
import { Agent, setGlobalDispatcher } from 'undici';

const USAGE_FIELDS = ['input', 'output', 'cacheRead', 'cacheWrite'] as const;

export type Totals = Record<(typeof USAGE_FIELDS)[number] | 'cost', number>;
type UsageBucket = Partial<Record<(typeof USAGE_FIELDS)[number], number>> & { cost?: { total?: number } };

// Every bench call presents the pod certificate and may wait as long as a delivery takes.
export function usePodIdentity(): void {
  setGlobalDispatcher(new Agent({
    connect: { cert: readFileSync(`${TLS_DIR}/tls.crt`), key: readFileSync(`${TLS_DIR}/tls.key`), ca: readFileSync(`${TLS_DIR}/ca.crt`) },
    bodyTimeout: 0,
    headersTimeout: 0,
  }));
}

// An agent's session spend so far, summed over its models.
export async function usageOf(agentUrl: string): Promise<Totals> {
  const response = await fetch(`${agentUrl}/usage`);
  const state = (await response.json()) as { models: Record<string, UsageBucket> };
  const totals: Totals = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 };
  for (const bucket of Object.values(state.models)) {
    for (const field of USAGE_FIELDS) totals[field] += bucket[field] ?? 0;
    totals.cost += bucket.cost?.total ?? 0;
  }
  return totals;
}

export function spentBetween(before: Totals, after: Totals): Totals {
  const spent = { ...after };
  for (const key of Object.keys(after) as (keyof Totals)[]) spent[key] = after[key] - before[key];
  return spent;
}
