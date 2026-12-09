import { appendFileSync } from 'node:fs';
import { defineExtension, GenerationTask, hook, ToolTask } from '@earendil-works/pi-durable';
import type { Models, Usage } from '@earendil-works/pi-ai';
import { parseModelSpec, type ModelSpec } from './model.ts';

// The factory's side of the dashboard: model, tool, message and diff events go out to it, live tuning comes back.
// Both are no-ops without DASHBOARD_URL. Content goes here instead of the logs.
const DASHBOARD_URL = process.env.DASHBOARD_URL ?? '';
const SOURCE = process.env.POD_NAME ?? 'unknown';
const POD_ROLE = SOURCE.replace(/-\d+$/, '');
// A process whose stdout is consumed by its parent (the note reviewer) logs model calls to this file instead.
const LLM_LOG = process.env.LLM_LOG ?? '';
const FLUSH_DELAY_MS = 500;
const POST_TIMEOUT_MS = 5_000;
const TUNING_TIMEOUT_MS = 2_000;
const MAX_QUEUED_EVENTS = 2_000;
const MAX_BATCH_EVENTS = 200;
const MAX_TEXT_CHARS = 50_000;

type EventKind = 'llm' | 'tool' | 'message' | 'diff' | 'status';
type FactoryEvent = { time: string; source: string; kind: EventKind; feature?: string; data: Record<string, unknown> };
export type Role = 'orchestrator' | 'planner' | 'coder' | 'reviewer' | 'advisor';
type Tuning = { roles?: Partial<Record<Role, { model?: string }>>; maxRounds?: number };
export type Diff = { branch: string; patch: string };

const queue: FactoryEvent[] = [];
let flushTimer: NodeJS.Timeout | undefined;

export function emit(kind: EventKind, data: Record<string, unknown>, feature?: string): void {
  if (!DASHBOARD_URL) return;
  queue.push({ time: new Date().toISOString(), source: SOURCE, kind, feature, data: clipped(data) });
  // The dashboard being down must not grow memory: the oldest events go first.
  if (queue.length > MAX_QUEUED_EVENTS) queue.splice(0, queue.length - MAX_QUEUED_EVENTS);
  flushTimer ??= setTimeout(flush, FLUSH_DELAY_MS).unref();
}

export type TokenUsage = { input: number; output: number; cacheRead: number; cacheWrite: number; cost: number };
export type LlmCall = { role: string; provider: string; model: string; stopReason: string; durationMs: number } & TokenUsage;

// One log line per model call, read by Grafana through Loki; text and thinking go only to the dashboard.
export function recordLlm(call: LlmCall, content?: Record<string, unknown>, feature?: string): void {
  const line = `${JSON.stringify({ time: new Date().toISOString(), component: 'llm', event: 'call', feature, ...call })}\n`;
  if (LLM_LOG) appendFileSync(LLM_LOG, line);
  else process.stdout.write(line);
  if (content) emit('llm', { ...call, ...content }, feature);
}

export function usageOf(usage: Usage | undefined): TokenUsage {
  return { input: usage?.input ?? 0, output: usage?.output ?? 0, cacheRead: usage?.cacheRead ?? 0, cacheWrite: usage?.cacheWrite ?? 0, cost: usage?.cost.total ?? 0 };
}

async function flush(): Promise<void> {
  const batch = queue.splice(0, MAX_BATCH_EVENTS);
  try {
    await fetch(`${DASHBOARD_URL}/api/events`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(batch),
      signal: AbortSignal.timeout(POST_TIMEOUT_MS),
    });
  } catch {
    // Telemetry is best effort: a lost batch costs the dashboard a few events, never the factory a run.
  }
  flushTimer = queue.length > 0 ? setTimeout(flush, FLUSH_DELAY_MS).unref() : undefined;
}

function clipped(data: Record<string, unknown>): Record<string, unknown> {
  const entries = Object.entries(data).map(([key, value]) => {
    if (typeof value !== 'string' || value.length <= MAX_TEXT_CHARS) return [key, value];
    return [key, `${value.slice(0, MAX_TEXT_CHARS)}\n[cut at ${MAX_TEXT_CHARS} characters of ${value.length}]`];
  });
  return Object.fromEntries(entries);
}

// Every model answer and tool result of this agent's conversations; `diffOf` adds the working copy's diff after a change.
export function telemetryExtension(diffOf?: () => Promise<Diff | undefined>) {
  return defineExtension({
    name: 'telemetry',
    hooks: [
      hook(GenerationTask, {
        afterResponse: (message, api) => {
          const text = message.content.flatMap((block) => (block.type === 'text' ? [block.text] : [])).join('');
          const thinking = message.content.flatMap((block) => (block.type === 'thinking' ? [block.thinking] : [])).join('');
          const toolCalls = message.content.flatMap((block) => (block.type === 'toolCall' ? [block.name] : []));
          const call = { role: POD_ROLE, provider: message.provider, model: message.model, stopReason: message.stopReason, durationMs: Date.now() - message.timestamp, ...usageOf(message.usage) };
          recordLlm(call, { conversation: api.conversationId, text, thinking, toolCalls });
        },
      }),
      hook(ToolTask, {
        afterTool: async (call, result, api) => {
          const output = (result.output ?? []).flatMap((block) => (block.type === 'text' ? [block.text] : [])).join('');
          emit('tool', { conversation: api.conversationId, tool: call.name, arguments: JSON.stringify(call.arguments), output, isError: result.isError ?? false });
          // Not awaited: the diff takes several git processes, and the coder's next step must not wait for telemetry.
          if (diffOf && CHANGING_TOOLS.has(call.name) && !result.isError) scheduleDiff(diffOf);
          return undefined;
        },
      }),
    ],
  });
}

const CHANGING_TOOLS = new Set(['git_checkout', 'git_merge', 'git_commit', 'write', 'edit', 'delete_file']);

let diffRunning = false;
let diffWanted = false;

function scheduleDiff(diffOf: () => Promise<Diff | undefined>): void {
  diffWanted = true;
  if (diffRunning) return;
  diffRunning = true;
  void (async () => {
    while (diffWanted) {
      diffWanted = false;
      await emitDiff(diffOf);
    }
    diffRunning = false;
  })();
}

async function emitDiff(diffOf: () => Promise<Diff | undefined>): Promise<void> {
  try {
    const diff = await diffOf();
    if (diff) emit('diff', diff, diff.branch.split('/').at(-1));
  } catch {
    // A diff that cannot be taken, such as during a checkout of another coder's branch, waits for the next change.
  }
}

// A tuned model replaces the configured one only within its provider, since other providers' keys are not in this pod,
// and only when the catalog has it.
export async function tunedModel(role: Role, configured: ModelSpec, models: Models): Promise<ModelSpec> {
  const override = (await currentTuning()).roles?.[role]?.model;
  if (!override?.includes('/')) return configured;
  const tuned = parseModelSpec(override);
  const usable = tuned.provider === configured.provider && models.getModel(tuned.provider, tuned.modelId);
  return usable ? tuned : configured;
}

export async function currentTuning(): Promise<Tuning> {
  if (!DASHBOARD_URL) return {};
  try {
    const response = await fetch(`${DASHBOARD_URL}/api/tuning`, { signal: AbortSignal.timeout(TUNING_TIMEOUT_MS) });
    return response.ok ? (await response.json()) as Tuning : {};
  } catch {
    return {};
  }
}
