import type { Models, ModelThinkingLevel, Provider } from '@earendil-works/pi-ai';
import { builtinModels } from '@earendil-works/pi-ai/providers/all';

export type ModelSpec = { provider: string; modelId: string; thinkingLevel?: ModelThinkingLevel };

const THINKING_LEVELS = new Set(['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']);
const CONTEXT_CAP_TOKENS = 262_144;
const HAIKU_CONTEXT_TOKENS = 100_000;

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
export function contextCapTokens(modelId: string, contextWindow: number): number {
  const cap = modelId.includes('haiku') ? HAIKU_CONTEXT_TOKENS : CONTEXT_CAP_TOKENS;
  return Math.min(cap, contextWindow);
}

// shortcut: pi-ai 1.5.2's catalog lacks deepseek-v4-flash, which the DeepSeek API serves; it borrows v4-pro's
// settings, so its cost is reported at Pro prices. Drop this once the catalog lists the model.
const CATALOG_ALIASES = [{ provider: 'deepseek', id: 'deepseek-v4-flash', name: 'DeepSeek V4 Flash', borrowsFrom: 'deepseek-v4-pro' }];

export function factoryModels(): Models {
  const models = builtinModels();
  for (const alias of CATALOG_ALIASES) {
    const provider = models.getProvider(alias.provider);
    const borrowed = models.getModel(alias.provider, alias.borrowsFrom);
    if (!provider || !borrowed || models.getModel(alias.provider, alias.id)) continue;
    const extended: Provider = { ...provider, getModels: () => [...provider.getModels(), { ...borrowed, id: alias.id, name: alias.name }] };
    delete (extended as { getAllModels?: unknown }).getAllModels;
    models.setProvider(extended);
  }
  return models;
}
