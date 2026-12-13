// The factory as a functional spec: its roles, who may call each, and the settings each reads. A binding (deploy/factory.ts
// for Kubernetes, deploy/local.ts for local processes) decides only where each agent runs and how it is addressed.
import type { CustomModel, CustomProvider } from '../agent/model.ts';
import type { SandboxSettings } from './extensions.ts';

export type Role = { model: string; replicas?: number; contextTokens?: number };
export type JudgeRole = Role & { confidenceFloor?: number };
export type FactoryConfig = {
  name: string;
  image: string;
  providerKeys: Record<string, string>;
  // OpenAI-compatible providers outside pi-ai's catalog, by provider id; a role names one as `<id>/<model id>`.
  providers?: Record<string, { baseUrl: string; models: CustomModel[] }>;
  // Directories, relative to the factory file, applied in order; see extensions.ts for their layout.
  extensions?: string[];
  // `merge`: how reviews affect delivery: advisory (default), rule or judge. `judgeModel`: the review judge's model; defaults to the reviewer's.
  review?: { merge?: string; judgeModel?: string };
  humanTimeoutSeconds?: number;
  sandbox: Partial<SandboxSettings>;
  // Without `advisor`, the orchestrator gets no consult_advisor.
  // Only the orchestrator ever gets it.
  // Without `designer`, no designer service runs; only the planner may call it.
  // `reviewer.types` runs a review type on its own model, by type name; other types use the reviewer's model.
  roles: Record<'orchestrator' | 'planner' | 'coder' | 'reviewer', Role> & { judge: JudgeRole } & { advisor?: Role; designer?: Role; reviewer: { types?: Record<string, { model: string }> } };
};
// `secret`: the value is the provider credential of that name, which the binding supplies.
export type Env = { name: string; value: string; secret?: false } | { name: string; secret: true };
export type AgentSpec = {
  role: string;
  env: Env[];
  replicas?: number;
  // Node entry point, relative to the repository root; agent/agent.ts when omitted.
  script?: string;
  // `a2a`: an LLM agent answering A2A; `https`: a JSON service.
  port: 'a2a' | 'https';
  prompts?: boolean;
};
export type Addresses = {
  agentUrl: (role: string, index: number) => string;
  codeRepo: string;
  scenariosRepo: string;
  // Matches every address the launcher hands out, so the judge calls nothing else.
  sandboxAddressPattern: string;
};

export function agentSpecs(config: FactoryConfig, at: Addresses): AgentSpec[] {
  const { roles } = config;
  const codeRepo = value('CODE_REPO_URL', at.codeRepo);
  const coderUrls = value('CODER_URLS', Array.from({ length: replicasOf(roles.coder) }, (_, index) => at.agentUrl('coder', index)).join(','));
  const integratorUrl = value('INTEGRATOR_URL', at.agentUrl('integrator', 0));
  const merge = reviewMergeOf(config);
  const mergeEnv = merge ? [value('REVIEW_MERGE', merge)] : [];
  const judgeModel = config.review?.judgeModel;
  const judgeEnv = judgeModel ? [value('REVIEW_JUDGE_MODEL', judgeModel), ...keyEnv(config, { model: judgeModel })] : [];
  const advisor = roles.advisor ? [value('ADVISOR_MODEL', roles.advisor.model), ...keyEnv(config, roles.advisor)] : [];
  return [
    {
      role: 'orchestrator',
      port: 'a2a',
      prompts: true,
      env: [
        value('CALLERS', 'operator,planner'),
        coderUrls,
        value('PLANNER_URL', at.agentUrl('planner', 0)),
        value('REVIEWER_URL', at.agentUrl('reviewer', 0)),
        integratorUrl,
        value('JUDGE_URL', at.agentUrl('judge', 0)),
        value('LAUNCHER_URL', at.agentUrl('launcher', 0)),
        codeRepo,
        value('SANDBOX_OBSERVER', SANDBOX_OBSERVER),
        ...modelEnv(config, roles.orchestrator),
        ...advisor,
        ...mergeEnv,
        ...(config.humanTimeoutSeconds === undefined ? [] : [value('HUMAN_TIMEOUT_SECONDS', String(config.humanTimeoutSeconds))]),
      ],
    },
    { role: 'planner', port: 'a2a', prompts: true, env: [value('CALLERS', 'orchestrator,operator'), value('ORCHESTRATOR_URL', at.agentUrl('orchestrator', 0)), ...(roles.designer ? [value('DESIGNER_URL', at.agentUrl('designer', 0))] : []), ...modelEnv(config, roles.planner)] },
    { role: 'coder', port: 'a2a', prompts: true, replicas: replicasOf(roles.coder), env: [value('CALLERS', 'orchestrator,coder'), codeRepo, coderUrls, ...modelEnv(config, roles.coder)] },
    {
      role: 'judge',
      port: 'https',
      script: 'agent/judge.ts',
      env: [value('CALLERS', 'orchestrator'), value('SCENARIOS_REPO_URL', at.scenariosRepo), value('SANDBOX_ADDRESS_PATTERN', at.sandboxAddressPattern), ...modelEnv(config, roles.judge), ...(roles.judge.confidenceFloor === undefined ? [] : [value('CONFIDENCE_FLOOR', String(roles.judge.confidenceFloor))])],
    },
    { role: 'reviewer', port: 'https', prompts: true, script: 'agent/reviewer.ts', env: uniqueEnv([value('CALLERS', 'orchestrator'), codeRepo, ...modelEnv(config, roles.reviewer), ...reviewModelsEnv(config, roles.reviewer.types), ...mergeEnv, ...judgeEnv]) },
    ...(roles.designer ? [{ role: 'designer', port: 'https' as const, prompts: true, script: 'agent/designer.ts', env: [value('CALLERS', 'planner'), ...modelEnv(config, roles.designer)] }] : []),
    {
      role: 'integrator',
      port: 'https',
      script: 'agent/integrator.ts',
      env: [value('CALLERS', 'orchestrator'), codeRepo],
    },
  ];
}

// The launcher accepts sandbox requests from this caller only, and opens each sandbox to this observer.
export const LAUNCHER_CALLER = 'orchestrator-0';
export const SANDBOX_OBSERVER = 'judge-0';

export function providersEnv(config: FactoryConfig): Env[] {
  if (!config.providers) return [];
  const providers: CustomProvider[] = Object.entries(config.providers).map(([id, { baseUrl, models }]) => {
    const apiKeyEnv = config.providerKeys[id];
    if (!apiKeyEnv) throw new Error(`providerKeys has no entry for provider ${id}`);
    // One key serves every factory; the factory name tells them apart in the provider's logs.
    return { id, baseUrl, apiKeyEnv, headers: { 'X-Caller-Namespace': config.name }, models };
  });
  return [value('MODEL_PROVIDERS', JSON.stringify(providers))];
}

export function replicasOf(role: Role): number {
  return role.replicas ?? 1;
}

export function value(name: string, text: string): Env {
  return { name, value: text };
}

function modelEnv(config: FactoryConfig, role: Role): Env[] {
  const env = [value('MODEL', role.model), ...keyEnv(config, role)];
  if (role.contextTokens) env.push(value('CONTEXT_TOKENS', String(role.contextTokens)));
  return env;
}

const REVIEW_MERGE_NAMES = ['advisory', 'rule', 'judge'];

// review.merge as written, or undefined when the factory leaves it out; an unknown value is refused.
export function reviewMergeOf(config: FactoryConfig): string | undefined {
  const merge = config.review?.merge;
  if (merge === undefined) return undefined;
  if (!REVIEW_MERGE_NAMES.includes(merge)) throw new Error(`review.merge has unknown value ${JSON.stringify(merge)}; expected one of: ${REVIEW_MERGE_NAMES.join(', ')}`);
  return merge;
}

// A provider key shared by several models is listed once.
function uniqueEnv(env: Env[]): Env[] {
  return env.filter((entry, index) => !entry.secret || env.findIndex((other) => other.secret && other.name === entry.name) === index);
}

const REVIEW_TYPE_NAMES = ['code', 'ux', 'ui', 'safety'];

// REVIEW_MODELS and the provider keys of the models it lists, only when the factory sets `types`.
export function reviewModelsEnv(config: FactoryConfig, types: Record<string, { model: string }> | undefined): Env[] {
  if (types === undefined) return [];
  const models: Record<string, string> = {};
  const keys = new Map<string, Env>();
  for (const [type, entry] of Object.entries(types)) {
    if (!REVIEW_TYPE_NAMES.includes(type)) throw new Error(`roles.reviewer.types has unknown review type ${type}; expected one of: ${REVIEW_TYPE_NAMES.join(', ')}`);
    if (typeof entry?.model !== 'string' || !entry.model) throw new Error(`roles.reviewer.types.${type} needs a string model`);
    models[type] = entry.model;
    for (const key of keyEnv(config, entry)) keys.set(key.name, key);
  }
  // The reviewer's own key is already in its env.
  for (const key of keyEnv(config, config.roles.reviewer)) keys.delete(key.name);
  return [value('REVIEW_MODELS', JSON.stringify(models)), ...keys.values()];
}

function keyEnv(config: FactoryConfig, { model }: { model: string }): Env[] {
  const provider = model.split('/')[0];
  const key = config.providerKeys[provider];
  if (!key) throw new Error(`providerKeys has no entry for provider ${provider} of model ${model}`);
  return [{ name: key, secret: true }];
}
