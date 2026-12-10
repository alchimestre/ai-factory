import { randomUUID } from 'node:crypto';
import { appendFileSync } from 'node:fs';
import { defineExtension, GenerationTask, hook, ToolTask } from '@earendil-works/pi-durable';
import type { Usage } from '@earendil-works/pi-ai';

// What a pod reports about its work, one JSON log line each: Grafana reads the model calls through Loki, and the
// factories view (viewer/) reads every line. Names and numbers only: model text and tool output stay out of the logs.
const POD_ROLE = (process.env.POD_NAME ?? 'unknown').replace(/-\d+$/, '');
// A process whose stdout is consumed by its parent (the note reviewer) logs to this file instead.
const LLM_LOG = process.env.LLM_LOG ?? '';

export type TokenUsage = { input: number; output: number; cacheRead: number; cacheWrite: number; cost: number };
export type LlmCall = { role: string; provider: string; model: string; stopReason: string; durationMs: number } & TokenUsage;

export function recordLlm(call: LlmCall, feature?: string): void {
  write({ component: 'llm', event: 'call', feature, ...call });
}

export function usageOf(usage: Usage | undefined): TokenUsage {
  return { input: usage?.input ?? 0, output: usage?.output ?? 0, cacheRead: usage?.cacheRead ?? 0, cacheWrite: usage?.cacheWrite ?? 0, cost: usage?.cost.total ?? 0 };
}

// One line when a call to another pod starts and one when it ends, so the factories view draws it while it runs.
export async function tracked<T>(to: string, what: string, call: () => Promise<T>): Promise<T> {
  const id = randomUUID();
  write({ component: POD_ROLE, event: 'calling', id, to, what });
  try {
    return await call();
  } finally {
    write({ component: POD_ROLE, event: 'called', id });
  }
}

export function telemetryExtension() {
  return defineExtension({
    name: 'telemetry',
    hooks: [
      hook(GenerationTask, {
        afterResponse: (message) => {
          recordLlm({ role: POD_ROLE, provider: message.provider, model: message.model, stopReason: message.stopReason, durationMs: Date.now() - message.timestamp, ...usageOf(message.usage) });
        },
      }),
      hook(ToolTask, {
        afterTool: async (call, result) => {
          write({ component: 'tool', event: 'call', tool: call.name, isError: result.isError ?? false });
          return undefined;
        },
      }),
    ],
  });
}

function write(fields: object): void {
  const line = `${JSON.stringify({ time: new Date().toISOString(), ...fields })}\n`;
  if (LLM_LOG) appendFileSync(LLM_LOG, line);
  else process.stdout.write(line);
}
