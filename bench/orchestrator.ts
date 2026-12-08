// Usage, inside the operator pod: node bench/orchestrator.ts < spec.md
// Sends one specification to the orchestrator and prints its run time, its spend and its report as one JSON line.
import { readFileSync } from 'node:fs';
import { connectAgent, isTask, newMessageId, sendText, textOf, waitForTask } from '@leocavalcante/pi-a2a/client';
import { spentBetween, usageOf, usePodIdentity } from './usage.ts';

const ORCHESTRATOR_URL = process.env.ORCHESTRATOR_URL ?? '';
if (!ORCHESTRATOR_URL) throw new Error('ORCHESTRATOR_URL is not set');

usePodIdentity();
const spec = readFileSync(0, 'utf8');
const before = await usageOf(ORCHESTRATOR_URL);
const started = Date.now();
const client = await connectAgent(ORCHESTRATOR_URL);
const response = await sendText(client, spec, { messageId: newMessageId() });
const result = isTask(response) ? await waitForTask(client, response.id) : response;
const seconds = Math.round((Date.now() - started) / 1000);
const usage = spentBetween(before, await usageOf(ORCHESTRATOR_URL));
const state = isTask(result) ? result.status?.state : 'message';
console.log(JSON.stringify({ seconds, usage, state, report: textOf(result) }));
