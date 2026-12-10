import { createProvider, envApiKeyAuth, type Model, type Models, type ModelThinkingLevel } from '@earendil-works/pi-ai';
import { openAICompletionsApi } from '@earendil-works/pi-ai/api/openai-completions.lazy';
import { builtinModels } from '@earendil-works/pi-ai/providers/all';

export type ModelSpec = { provider: string; modelId: string; thinkingLevel?: ModelThinkingLevel };

// An OpenAI-compatible provider outside pi-ai's catalog: a factory file's `providers` entry plus the env var of its key.
export type CustomProvider = { id: string; baseUrl: string; apiKeyEnv: string; headers?: Record<string, string>; models: CustomModel[] };
export type CustomModel = { id: string; contextWindow: number; maxTokens: number; reasoning?: boolean };

const FREE = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };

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

// Built-in providers plus those of MODEL_PROVIDERS, the JSON list deploy/factory.ts writes from the factory file.
export function factoryModels(providersJson = process.env.MODEL_PROVIDERS): Models {
  const models = builtinModels();
  for (const provider of JSON.parse(providersJson || '[]') as CustomProvider[]) models.setProvider(customProvider(provider));
  return models;
}

function customProvider({ id, baseUrl, apiKeyEnv, headers, models }: CustomProvider) {
  return createProvider({
    id,
    name: id,
    baseUrl,
    auth: { apiKey: envApiKeyAuth(`${id} API key`, [apiKeyEnv]) },
    models: models.map((model) => chatModel(id, baseUrl, headers, model)),
    api: openAICompletionsApi(),
  });
}

function chatModel(provider: string, baseUrl: string, headers: Record<string, string> | undefined, { id, contextWindow, maxTokens, reasoning = false }: CustomModel): Model<'openai-completions'> {
  // llama.cpp, vLLM and Ollama reject the `developer` role and ignore reasoning_effort; thinking goes through the chat template and a token budget.
  const compat = { supportsDeveloperRole: false, supportsReasoningEffort: false, thinkingFormat: 'qwen-chat-template' as const, supportsThinkingTokenBudget: true };
  return { id, name: id, api: 'openai-completions', provider, baseUrl, reasoning, input: ['text'], cost: FREE, contextWindow, maxTokens, compat, ...(headers && { headers }) };
}
