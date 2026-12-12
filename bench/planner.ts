// Usage, inside the operator pod: node bench/planner.ts <feature>... < spec.md
// Sends one specification to the planner and prints its run time, its spend and a structural check of its plan as one JSON line.
import { readFileSync } from 'node:fs';
import { connectAgent, isTask, newMessageId, textOf, waitForTask } from '@leocavalcante/pi-a2a/client';
import { sendMessage } from '../agent/coder.ts';
import { A2A_CONNECTION } from '../agent/service.ts';
import { spentBetween, usageOf, usePodIdentity } from './usage.ts';

const PLAN_SECTIONS = new Set(['Assumptions', 'Too large', 'Shared skeleton']);
const BRIEF_PARTS = ['Objective', 'Interface', 'Acceptance criteria', 'Boundaries'];

const expected = process.argv.slice(2);
if (expected.length === 0) throw new Error('usage: node bench/planner.ts <feature>... < spec.md');
const plannerUrl = process.env.PLANNER_URL;
if (!plannerUrl) throw new Error('PLANNER_URL is not set');

usePodIdentity();
const spec = readFileSync(0, 'utf8');
const before = await usageOf(plannerUrl);
const started = Date.now();
const client = await connectAgent(plannerUrl, A2A_CONNECTION);
const response = await sendMessage(client, spec, newMessageId());
const plan = textOf(isTask(response) ? await waitForTask(client, response.id) : response);
const seconds = Math.round((Date.now() - started) / 1000);
const usage = spentBetween(before, await usageOf(plannerUrl));
console.log(JSON.stringify({ seconds, usage, ...checkPlan(plan, expected), plan }));

// Feature names must match the spec exactly, since the judge files scenarios under them; every brief needs every part.
function checkPlan(plan: string, features: string[]) {
  const sections = plan.split(/^## /m).slice(1).map((section) => ({ name: section.split('\n')[0].trim(), body: section }));
  const briefs = sections.filter((section) => !PLAN_SECTIONS.has(section.name));
  const order = briefs.map((brief) => brief.name);
  const incomplete = briefs.filter((brief) => BRIEF_PARTS.some((part) => !brief.body.includes(part))).map((brief) => brief.name);
  return {
    order,
    missing: features.filter((feature) => !order.includes(feature)),
    invented: order.filter((name) => !features.includes(name)),
    incomplete,
    tooLarge: sections.some((section) => section.name === 'Too large'),
  };
}
