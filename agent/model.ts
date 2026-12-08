import type { ModelThinkingLevel } from '@earendil-works/pi-ai';

export type ModelSpec = { provider: string; modelId: string; thinkingLevel?: ModelThinkingLevel };

const THINKING_LEVELS = new Set(['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']);
const CONTEXT_CAP_TOKENS = 262_144;

// `provider/model[:thinking]`, the omp model role syntax, e.g. `anthropic/claude-opus-5-5:medium`.
export function parseModelSpec(spec: string): ModelSpec {
  const slash = spec.indexOf('/');
  if (slash < 1) throw new Error(`model ${spec} must be provider/model[:thinking]`);
  const provider = spec.slice(0, slash);
  const rest = spec.slice(slash + 1);
  const colon = rest.lastIndexOf(':');
  const suffix = colon < 0 ? '' : rest.slice(colon + 1);
  if (!THINKING_LEVELS.has(suffix)) return { provider, modelId: rest };
  return { provider, modelId: rest.slice(0, colon), thinkingLevel: suffix as ModelThinkingLevel };
}

// Compaction starts at this many tokens of context, below the catalog window: the omp compaction thresholds.
// `configured` comes from the factory config, for models that degrade before their window fills.
export function contextCapTokens(configured: number | undefined, contextWindow: number): number {
  const cap = configured ?? CONTEXT_CAP_TOKENS;
  return Math.min(cap, contextWindow);
}

