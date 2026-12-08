// Usage, inside the operator pod: node bench/orchestrator.ts < spec.md
// Sends one specification to the orchestrator and prints its run time, its spend, the planner's spend and its report as one JSON line.
import { readFileSync } from 'node:fs';
import { connectAgent, isTask, newMessageId, sendText, textOf, waitForTask } from '@leocavalcante/pi-a2a/client';
import { spentBetween, usageOf, usePodIdentity } from './usage.ts';

const ORCHESTRATOR_URL = required('ORCHESTRATOR_URL');
const PLANNER_URL = required('PLANNER_URL');

usePodIdentity();
const spec = readFileSync(0, 'utf8');
const before = await usageOf(ORCHESTRATOR_URL);
const plannerBefore = await usageOf(PLANNER_URL);
const started = Date.now();
const client = await connectAgent(ORCHESTRATOR_URL);
const response = await sendText(client, spec, { messageId: newMessageId() });
const result = isTask(response) ? await waitForTask(client, response.id) : response;
const seconds = Math.round((Date.now() - started) / 1000);
const usage = spentBetween(before, await usageOf(ORCHESTRATOR_URL));
const plannerUsage = spentBetween(plannerBefore, await usageOf(PLANNER_URL));
const state = isTask(result) ? result.status?.state : 'message';
console.log(JSON.stringify({ seconds, usage, plannerUsage, state, report: textOf(result) }));

function required(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is not set`);
  return value;
}
