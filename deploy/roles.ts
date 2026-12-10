// The factory as a functional spec: its roles, who may call each, and the settings each reads. A binding (deploy/factory.ts
// for Kubernetes, deploy/local.ts for local processes) decides only where each agent runs and how it is addressed.
import type { CustomModel, CustomProvider } from '../agent/model.ts';
import type { SandboxSettings } from './extensions.ts';

export type Role = { model: string; replicas?: number; contextTokens?: number };
export type FactoryConfig = {
  name: string;
  image: string;
  providerKeys: Record<string, string>;
  // OpenAI-compatible providers outside pi-ai's catalog, by provider id; a role names one as `<id>/<model id>`.
  providers?: Record<string, { baseUrl: string; models: CustomModel[] }>;
  // Directories, relative to the factory file, applied in order; see extensions.ts for their layout.
  extensions?: string[];
  sandbox: Partial<SandboxSettings>;
  // Without `advisor`, no agent gets consult_advisor and notes are checked by the reviewer's model.
  roles: Record<'orchestrator' | 'planner' | 'coder' | 'reviewer' | 'judge', Role> & { advisor?: Role };
  // `false`: no Truthiness notes; the integrator keeps no store and coders get no lookup_notes or draft_note.
  notes?: boolean;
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
  noteReviewer: string;
  // Where the integrator's note reviewer writes its telemetry, since truthiness keeps its stdout.
  llmLog: string;
};

export function agentSpecs(config: FactoryConfig, at: Addresses): AgentSpec[] {
  const { roles } = config;
  const codeRepo = value('CODE_REPO_URL', at.codeRepo);
  const coderUrls = value('CODER_URLS', Array.from({ length: replicasOf(roles.coder) }, (_, index) => at.agentUrl('coder', index)).join(','));
  const integratorUrl = value('INTEGRATOR_URL', at.agentUrl('integrator', 0));
  const noteChecker = roles.advisor ?? roles.reviewer;
  const advisor = roles.advisor ? [value('ADVISOR_MODEL', roles.advisor.model), ...keyEnv(config, roles.advisor)] : [];
  const notesOff = config.notes === false ? [value('NOTES', 'off')] : [];
  const noteReviewer = notesOff.length ? notesOff : [value('TRUTHINESS_REVIEWER', at.noteReviewer), value('LLM_LOG', at.llmLog), value('ADVISOR_MODEL', noteChecker.model), ...keyEnv(config, noteChecker)];
  return [
    {
      role: 'orchestrator',
      port: 'a2a',
      prompts: true,
      env: [
        value('CALLERS', 'operator'),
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
        ...notesOff,
      ],
    },
    { role: 'planner', port: 'a2a', prompts: true, env: [value('CALLERS', 'orchestrator,operator'), ...modelEnv(config, roles.planner), ...advisor] },
    { role: 'coder', port: 'a2a', prompts: true, replicas: replicasOf(roles.coder), env: [value('CALLERS', 'orchestrator,coder'), codeRepo, coderUrls, integratorUrl, ...modelEnv(config, roles.coder), ...notesOff] },
    {
      role: 'judge',
      port: 'https',
      script: 'agent/judge.ts',
      env: [value('CALLERS', 'orchestrator'), value('SCENARIOS_REPO_URL', at.scenariosRepo), value('SANDBOX_ADDRESS_PATTERN', at.sandboxAddressPattern), ...modelEnv(config, roles.judge)],
    },
    { role: 'reviewer', port: 'https', prompts: true, script: 'agent/reviewer.ts', env: [value('CALLERS', 'orchestrator'), codeRepo, ...modelEnv(config, roles.reviewer)] },
    {
      role: 'integrator',
      port: 'https',
      script: 'agent/integrator.ts',
      env: [value('CALLERS', 'orchestrator,coder'), codeRepo, ...noteReviewer],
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

function keyEnv(config: FactoryConfig, { model }: Role): Env[] {
  const provider = model.split('/')[0];
  const key = config.providerKeys[provider];
  if (!key) throw new Error(`providerKeys has no entry for provider ${provider} of model ${model}`);
  return [{ name: key, secret: true }];
}
