// The factory as a functional spec: its roles, who may call each, and the settings each reads. A binding (deploy/factory.ts
// for Kubernetes, deploy/local.ts for local processes) decides only where each agent runs and how it is addressed.
import { REVIEW_MERGES } from '../agent/reviewer.ts';
import type { CustomModel, CustomProvider } from '../agent/model.ts';
import type { SandboxSettings } from './extensions.ts';
import { parseQuota, type QuotaConfig } from '../agent/quota.ts';
import { APP_PORT, RENDER_PORT } from '../launcher/sandbox.ts';

// The addresses the launcher hands out for a sandbox in `namespace`: the app on APP_PORT and the renderer on RENDER_PORT.
export function sandboxAddressPattern(namespace: string): string {
  return `^sb-[a-z0-9-]+\\.${namespace}\\.svc:(${APP_PORT}|${RENDER_PORT})$`;
}

export type Role = { model: string; replicas?: number; contextTokens?: number };
type JudgeRole = Role & { confidenceFloor?: number };
export type FactoryConfig = {
  name: string;
  image: string;
  providerKeys: Record<string, string>;
  // OpenAI-compatible providers outside pi-ai's catalog, by provider id; a role names one as `<id>/<model id>`.
  providers?: Record<string, { baseUrl: string; models: CustomModel[] }>;
  // Directories, relative to the factory file, applied in order; see extensions.ts for their layout.
  extensions?: string[];
  // `merge`: how reviews affect delivery: advisory (default) or judge. `judgeModel`: the review judge's model; defaults to the reviewer's.
  review?: { merge?: string; judgeModel?: string };
  humanTimeoutSeconds?: number;
  // Spend limits over a rolling window; without it nothing is limited. Checked by quotaEnv.
  quota?: QuotaConfig;
  sandbox: Partial<SandboxSettings>;
  // Without `advisor`, the orchestrator gets no consult_advisor.
  // Only the orchestrator ever gets it.
  // Without `designer`, no designer service runs; only the planner may call it.
  roles: Record<'orchestrator' | 'planner' | 'coder' | 'reviewer', Role> & { judge: JudgeRole } & { advisor?: Role; designer?: Role };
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
type Addresses = {
  agentUrl: (role: string, index: number) => string;
  codeRepo: string;
  scenariosRepo: string;
  // Matches every address the launcher hands out, so the judge calls nothing else.
  sandboxAddressPattern: string;
};

export function agentSpecs(config: FactoryConfig, at: Addresses): AgentSpec[] {
  const { roles } = config;
  for (const [name, role] of Object.entries(roles)) {
    if (name !== 'coder' && role?.replicas !== undefined) throw new Error(`roles.${name}.replicas is not supported; only roles.coder.replicas is`);
  }
  const coderReplicas = roles.coder.replicas ?? 1;
  const codeRepo = value('CODE_REPO_URL', at.codeRepo);
  const coderUrls = value('CODER_URLS', Array.from({ length: coderReplicas }, (_, index) => at.agentUrl('coder', index)).join(','));
  const integratorUrl = value('INTEGRATOR_URL', at.agentUrl('integrator', 0));
  humanTimeoutOf(config);
  const quota = quotaEnv(config);
  const merge = reviewMergeOf(config);
  const mergeEnv = value('REVIEW_MERGE', merge);
  const judgeModel = config.review?.judgeModel;
  const judgeEnv = judgeModel ? [value('REVIEW_JUDGE_MODEL', judgeModel), ...keyEnv(config, { model: judgeModel })] : [];
  const advisor = roles.advisor ? [value('ADVISOR_MODEL', roles.advisor.model), ...keyEnv(config, roles.advisor)] : [];
  // Every role with a model reaches the orchestrator's quota routes, so it is a caller there and knows its address.
  const orchestratorUrl = value('ORCHESTRATOR_URL', at.agentUrl('orchestrator', 0));
  const modelCallers = ['planner', 'coder', 'judge', 'reviewer', ...(roles.designer ? ['designer'] : [])];
  const specs: AgentSpec[] = [
    {
      role: 'orchestrator',
      port: 'a2a',
      prompts: true,
      env: [
        value('CALLERS', ['operator', ...modelCallers].join(',')),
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
        mergeEnv,
        ...quota,
        ...(config.humanTimeoutSeconds === undefined ? [] : [value('HUMAN_TIMEOUT_SECONDS', String(config.humanTimeoutSeconds))]),
      ],
    },
    { role: 'planner', port: 'a2a', prompts: true, env: [value('CALLERS', 'orchestrator,operator'), orchestratorUrl, ...(roles.designer ? [value('DESIGNER_URL', at.agentUrl('designer', 0))] : []), ...modelEnv(config, roles.planner)] },
    { role: 'coder', port: 'a2a', prompts: true, replicas: coderReplicas, env: [value('CALLERS', 'orchestrator'), orchestratorUrl, codeRepo, ...modelEnv(config, roles.coder)] },
    {
      role: 'judge',
      port: 'https',
      script: 'agent/judge.ts',
      env: [value('CALLERS', 'orchestrator'), orchestratorUrl, value('SCENARIOS_REPO_URL', at.scenariosRepo), value('SANDBOX_ADDRESS_PATTERN', at.sandboxAddressPattern), ...modelEnv(config, roles.judge), ...(roles.judge.confidenceFloor === undefined ? [] : [value('CONFIDENCE_FLOOR', String(roles.judge.confidenceFloor))])],
    },
    { role: 'reviewer', port: 'https', prompts: true, script: 'agent/reviewer.ts', env: [value('CALLERS', 'orchestrator'), orchestratorUrl, codeRepo, ...modelEnv(config, roles.reviewer), mergeEnv, ...judgeEnv] },
    ...(roles.designer ? [{ role: 'designer', port: 'https' as const, prompts: true, script: 'agent/designer.ts', env: [value('CALLERS', 'planner'), orchestratorUrl, ...modelEnv(config, roles.designer)] }] : []),
    {
      role: 'integrator',
      port: 'https',
      script: 'agent/integrator.ts',
      env: [value('CALLERS', 'orchestrator'), codeRepo],
    },
  ];
  return specs.map((spec) => ({ ...spec, env: uniqueEnv(spec.env) }));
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

export function value(name: string, text: string): Env {
  return { name, value: text };
}

function modelEnv(config: FactoryConfig, role: Role): Env[] {
  const env = [value('MODEL', role.model), ...keyEnv(config, role)];
  if (role.contextTokens) env.push(value('CONTEXT_TOKENS', String(role.contextTokens)));
  return env;
}

// humanTimeoutSeconds, when present, must be a non-negative integer; anything else is refused.
export function humanTimeoutOf(config: FactoryConfig): void {
  const human = config.humanTimeoutSeconds;
  if (human !== undefined && !(Number.isInteger(human) && human >= 0)) throw new Error(`humanTimeoutSeconds: unsupported value ${JSON.stringify(human)} (expected a non-negative integer)`);
}

// The orchestrator's QUOTA variable: the factory file's quota block as JSON, none without one. A bad block is refused naming its key.
export function quotaEnv(config: FactoryConfig): Env[] {
  const quota = parseQuota(config.quota, config.providerKeys);
  return quota ? [value('QUOTA', JSON.stringify(quota))] : [];
}

// review.merge, advisory when the factory leaves it out; any other value is refused.
function reviewMergeOf(config: FactoryConfig): string {
  const merge = config.review?.merge;
  if (merge === undefined) return 'advisory';
  if (!(REVIEW_MERGES as readonly string[]).includes(merge)) throw new Error(`review.merge: unsupported value ${JSON.stringify(merge)} (expected ${REVIEW_MERGES.join(' or ')})`);
  return merge;
}

// A provider key shared by several models is listed once.
function uniqueEnv(env: Env[]): Env[] {
  return env.filter((entry, index) => !entry.secret || env.findIndex((other) => other.secret && other.name === entry.name) === index);
}

function keyEnv(config: FactoryConfig, { model }: { model: string }): Env[] {
  const provider = model.split('/')[0];
  const key = config.providerKeys[provider];
  if (!key) throw new Error(`providerKeys has no entry for provider ${provider} of model ${model}`);
  return [{ name: key, secret: true }];
}
