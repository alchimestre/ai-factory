import { defineExtension, GenerationTask, hook } from '@earendil-works/pi-durable';
import type { Usage } from '@earendil-works/pi-ai';

// Asks the orchestrator's quota ledger before a model request and tells it the spend after. Without ORCHESTRATOR_URL it does nothing;
// when the orchestrator cannot be reached the request goes anyway.
const TIMEOUT_MS = 10_000;
const LOG_EVERY_MS = 60_000;
let lastLogged = 0;

function base(): string | undefined {
  return process.env.ORCHESTRATOR_URL || undefined;
}

function failed(what: string, error: unknown): void {
  const now = Date.now();
  if (now - lastLogged < LOG_EVERY_MS) return;
  lastLogged = now;
  process.stdout.write(`${JSON.stringify({ time: new Date(now).toISOString(), component: 'quota-client', event: 'unavailable', what, error: String(error) })}\n`);
}

export function resetQuotaLog(): void {
  lastLogged = 0;
}

export async function waitForQuota(provider: string): Promise<void> {
  const url = base();
  if (!url) return;
  for (;;) {
    let resumeAt: number | undefined;
    try {
      const response = await fetch(`${url}/quota/wait?provider=${encodeURIComponent(provider)}`, { signal: AbortSignal.timeout(TIMEOUT_MS) });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const body: unknown = await response.json();
      const value = body !== null && typeof body === 'object' && !Array.isArray(body) ? (body as { resumeAt?: unknown }).resumeAt : undefined;
      if (typeof value === 'number' && Number.isFinite(value)) resumeAt = value;
    } catch (error) {
      failed('wait', error);
      return;
    }
    if (resumeAt === undefined || resumeAt <= Date.now()) return;
    await new Promise((resolve) => setTimeout(resolve, resumeAt - Date.now()));
  }
}

export async function reportSpend(provider: string, usage: { usd: number; tokens: number }): Promise<void> {
  const url = base();
  if (!url) return;
  try {
    const response = await fetch(`${url}/quota/spend`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ provider, usd: usage.usd, tokens: usage.tokens }),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
  } catch (error) {
    failed('spend', error);
  }
}

export function spendOf(usage: Usage | undefined): { usd: number; tokens: number } {
  return { usd: usage?.cost?.total ?? 0, tokens: (usage?.input ?? 0) + (usage?.output ?? 0) };
}

// The generation task's hooks: `provider` is the one this agent's model runs on.
export function quotaExtension(provider: string) {
  return defineExtension({
    name: 'quota',
    hooks: [
      hook(GenerationTask, {
        beforeRequest: async () => {
          await waitForQuota(provider);
          return undefined;
        },
        afterResponse: async (message) => {
          await reportSpend(message.provider, spendOf(message.usage));
        },
      }),
    ],
  });
}
