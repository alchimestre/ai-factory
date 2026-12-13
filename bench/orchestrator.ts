// Usage, inside the operator pod: node bench/orchestrator.ts < spec.md
// Sends one specification to the orchestrator and prints its run time, its spend, the planner's spend and its report as one JSON line.
import { readFileSync } from 'node:fs';
import { connectAgent, isTask, newMessageId, textOf, waitForTask } from '@leocavalcante/pi-a2a/client';
import { sendMessage } from '../agent/coder.ts';
import { A2A_CONNECTION, required } from '../agent/service.ts';
import { spentBetween, usageOf, usePodIdentity } from './usage.ts';

const ORCHESTRATOR_URL = required('ORCHESTRATOR_URL');
const PLANNER_URL = required('PLANNER_URL');

usePodIdentity();
const spec = readFileSync(0, 'utf8');
const before = await usageOf(ORCHESTRATOR_URL);
const plannerBefore = await usageOf(PLANNER_URL);
const started = Date.now();
const client = await connectAgent(ORCHESTRATOR_URL, A2A_CONNECTION);
const response = await sendMessage(client, spec, newMessageId());
// A bench run has no person: it never polls or answers questions, and stdin (the specification) is never read again.
const result = isTask(response) ? await waitForTask(client, response.id) : response;
const seconds = Math.round((Date.now() - started) / 1000);
const usage = spentBetween(before, await usageOf(ORCHESTRATOR_URL));
const plannerUsage = spentBetween(plannerBefore, await usageOf(PLANNER_URL));
const state = isTask(result) ? result.status?.state : 'message';
console.log(JSON.stringify({ seconds, usage, plannerUsage, state, report: textOf(result) }));
