// Usage, inside the operator pod: node bench/orchestrator.ts < spec.md
// Sends one specification to the orchestrator and prints its run time, its spend, the planner's spend and its report as one JSON line.
import { readFileSync } from 'node:fs';
import { connectAgent, isTask, newMessageId, textOf } from '@leocavalcante/pi-a2a/client';
import { A2A_CONNECTION, required } from '../agent/service.ts';
import { sendAndWait } from '../agent/shared.ts';
import { spentBetween, usageOf, usePodIdentity } from './usage.ts';

const ORCHESTRATOR_URL = required('ORCHESTRATOR_URL');
const PLANNER_URL = required('PLANNER_URL');

usePodIdentity();
const spec = readFileSync(0, 'utf8');
const before = await usageOf(ORCHESTRATOR_URL);
const plannerBefore = await usageOf(PLANNER_URL);
const started = Date.now();
const client = await connectAgent(ORCHESTRATOR_URL, A2A_CONNECTION);
// A bench run has no person: it never polls or answers questions, and stdin (the specification) is never read again.
const result = await sendAndWait(client, spec, newMessageId());
const seconds = Math.round((Date.now() - started) / 1000);
const usage = spentBetween(before, await usageOf(ORCHESTRATOR_URL));
const plannerUsage = spentBetween(plannerBefore, await usageOf(PLANNER_URL));
const state = isTask(result) ? result.status?.state : 'message';
console.log(JSON.stringify({ seconds, usage, plannerUsage, state, report: textOf(result) }));
