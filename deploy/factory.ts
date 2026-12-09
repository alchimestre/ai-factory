// Usage: node deploy/factory.ts <factory.yaml>   prints the factory's manifests; pipe them to `kubectl apply -f -`.
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { ApiObject, App, Chart } from 'cdk8s';
import { parse } from 'yaml';
import type { CustomModel, CustomProvider } from '../agent/model.ts';
import { extensionManifests, loadExtension, mergeSandbox, promptsWith, type Extension, type SandboxSettings } from './extensions.ts';
import { NPM_CACHE_PORT, npmCacheHost, sandboxPolicies } from './sandbox-policies.ts';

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
  roles: Record<'orchestrator' | 'planner' | 'advisor' | 'coder' | 'reviewer' | 'judge', Role>;
  dashboard?: { image: string };
};
type Env = { name: string; value?: string; valueFrom?: object };
type AgentSpec = {
  role: string;
  env: Env[];
  replicas?: number;
  command?: string[];
  port?: 'a2a' | 'https';
  prompts?: boolean;
};

const AGENT_PORT = 8443;
const ARCHIVE_PORT = 8080;
const FORGEJO_PORT = 443;
const AGENT_DATA_SIZE = '1Gi';
const FORGEJO_DATA_SIZE = '5Gi';
const NPM_CACHE_SIZE = '10Gi';
const DASHBOARD_PORT = 8080;
const AGENT_RESOURCES = { requests: { cpu: '100m', memory: '256Mi' }, limits: { memory: '2Gi' } };
const DASHBOARD_RESOURCES = { requests: { cpu: '50m', memory: '128Mi' }, limits: { memory: '1Gi' } };
const DASHBOARD_DATA_SIZE = '1Gi';
const NPM_CACHE_IMAGE = 'verdaccio/verdaccio:6.1.2';
const AGENT_USER_GROUP = 1000;
const CA_VALIDITY = '87600h';
const PROMPT_DIR = new URL('../agent/prompts/', import.meta.url);
// Must match EXTENSIONS_DIR in agent/agent.ts.
const EXTENSIONS_DIR = '/app/extensions';
const NOTE_REVIEWER = '/app/agent/note-reviewer.ts';
const AGENTS_LABEL = 'factory.example/agents';
const SANDBOXES_LABEL = 'factory.example/sandboxes';
const OWNER_LABEL = 'factory.example/agents-namespace';
const RUNTIME_LABEL = 'factory.example/runtime-class';

const configFile = required(process.argv[2], 'usage: node deploy/factory.ts <factory.yaml>');
const config = parse(readFileSync(configFile, 'utf8')) as FactoryConfig;
const extensions = (config.extensions ?? []).map((dir) => loadExtension(resolve(dirname(configFile), dir)));
const sandbox = mergeSandbox(config.sandbox, extensions);
const app = new App();
const chart = new Chart(app, config.name);
const ns = config.name;
const sandboxNs = `${ns}-sandboxes`;
let objectCount = 0;

namespaces();
certificateAuthority();
forgejo();
for (const manifest of sandboxPolicies(ns, sandboxNs, sandbox.egress, sandbox.allowedHosts)) add(manifest);
npmCache();
launcher();
prompts();
agents();
dashboard();
extensionTools();
for (const manifest of extensionManifests(extensions, { agents: ns, sandboxes: sandboxNs })) add(manifest);
process.stdout.write(app.synthYaml());

function namespaces(): void {
  add({ apiVersion: 'v1', kind: 'Namespace', metadata: { name: ns, labels: { [AGENTS_LABEL]: 'true' } } });
  const sandboxLabels: Record<string, string> = { [SANDBOXES_LABEL]: 'true', [OWNER_LABEL]: ns };
  if (sandbox.runtimeClass) sandboxLabels[RUNTIME_LABEL] = sandbox.runtimeClass;
  add({ apiVersion: 'v1', kind: 'Namespace', metadata: { name: sandboxNs, labels: sandboxLabels } });
}

function certificateAuthority(): void {
  add({ apiVersion: 'cert-manager.io/v1', kind: 'Issuer', metadata: { name: 'agents-ca-bootstrap', namespace: ns }, spec: { selfSigned: {} } });
  add({
    apiVersion: 'cert-manager.io/v1',
    kind: 'Certificate',
    metadata: { name: 'agents-ca', namespace: ns },
    spec: {
      isCA: true,
      commonName: `${ns}-ca`,
      secretName: 'agents-ca',
      duration: CA_VALIDITY,
      privateKey: { algorithm: 'ECDSA', size: 256 },
      issuerRef: { name: 'agents-ca-bootstrap', kind: 'Issuer' },
    },
  });
  add({ apiVersion: 'cert-manager.io/v1', kind: 'Issuer', metadata: { name: 'agents-ca', namespace: ns }, spec: { ca: { secretName: 'agents-ca' } } });
}

function forgejo(): void {
  add(headlessService('forgejo', 'https', FORGEJO_PORT));
  add({ apiVersion: 'v1', kind: 'ConfigMap', metadata: { name: 'forgejo-proxy', namespace: ns }, data: { 'nginx.conf': readDeployFile('forgejo-proxy.conf') } });
  const settings: Record<string, string> = {
    // Forgejo trusts X-WEBAUTH-USER from any caller that reaches it, so it must listen on localhost only.
    server__HTTP_ADDR: '127.0.0.1',
    server__HTTP_PORT: '3000',
    server__ROOT_URL: `https://forgejo-0.forgejo.${ns}.svc/`,
    server__DISABLE_SSH: 'true',
    database__DB_TYPE: 'sqlite3',
    security__INSTALL_LOCK: 'true',
    service__DISABLE_REGISTRATION: 'true',
    service__ENABLE_REVERSE_PROXY_AUTHENTICATION: 'true',
    service__ENABLE_REVERSE_PROXY_AUTHENTICATION_API: 'true',
    service__ENABLE_REVERSE_PROXY_AUTO_REGISTRATION: 'false',
  };
  const containers = [
    {
      name: 'forgejo',
      image: 'codeberg.org/forgejo/forgejo:15.0.12',
      env: Object.entries(settings).map(([key, value]) => ({ name: `FORGEJO__${key}`, value })),
      volumeMounts: [{ name: 'data', mountPath: '/data' }],
    },
    {
      name: 'proxy',
      image: 'nginx:1.29-alpine',
      ports: [{ name: 'https', containerPort: FORGEJO_PORT }],
      command: ['sh', '-c', readDeployFile('forgejo-proxy.sh')],
      volumeMounts: [
        { name: 'proxy-config', mountPath: '/etc/nginx/nginx.conf', subPath: 'nginx.conf', readOnly: true },
        { name: 'tls', mountPath: '/tls', readOnly: true },
      ],
    },
  ];
  const volumes = [{ name: 'proxy-config', configMap: { name: 'forgejo-proxy' } }, tlsVolume('forgejo', 'digital signature,server auth')];
  add(statefulSet('forgejo', 1, { automountServiceAccountToken: false, enableServiceLinks: false, containers, volumes }, FORGEJO_DATA_SIZE));
}

// Packages fetched once from the npm registry and kept; publishing is closed, so a build cannot plant a package for another.
function npmCache(): void {
  add({ apiVersion: 'v1', kind: 'ConfigMap', metadata: { name: 'npm-cache', namespace: ns }, data: { 'config.yaml': readDeployFile('npm-cache.yaml') } });
  add(headlessService('npm-cache', 'npm', NPM_CACHE_PORT));
  const builds = { namespaceSelector: { matchLabels: { 'kubernetes.io/metadata.name': sandboxNs } }, podSelector: { matchLabels: { phase: 'build' } } };
  add({
    apiVersion: 'networking.k8s.io/v1',
    kind: 'NetworkPolicy',
    metadata: { name: 'npm-cache', namespace: ns },
    spec: { podSelector: { matchLabels: { app: 'npm-cache' } }, policyTypes: ['Ingress'], ingress: [{ from: [builds], ports: [{ port: NPM_CACHE_PORT }] }] },
  });
  const container = {
    name: 'verdaccio',
    image: NPM_CACHE_IMAGE,
    ports: [{ name: 'npm', containerPort: NPM_CACHE_PORT }],
    readinessProbe: { tcpSocket: { port: 'npm' } },
    volumeMounts: [{ name: 'config', mountPath: '/verdaccio/conf', readOnly: true }, { name: 'data', mountPath: '/verdaccio/storage' }],
  };
  const pod = { automountServiceAccountToken: false, enableServiceLinks: false, containers: [container], volumes: [{ name: 'config', configMap: { name: 'npm-cache' } }] };
  add(statefulSet('npm-cache', 1, pod, NPM_CACHE_SIZE));
}

function launcher(): void {
  const identity = { apiVersion: 'v1', kind: 'ServiceAccount', metadata: { name: 'launcher', namespace: ns } };
  add(identity);
  const subjects = [{ kind: 'ServiceAccount', name: 'launcher', namespace: ns }];
  const observers = { apiGroups: ['apps'], resources: ['statefulsets'], resourceNames: ['judge'], verbs: ['get'] };
  add({ apiVersion: 'rbac.authorization.k8s.io/v1', kind: 'Role', metadata: { name: 'launcher-observers', namespace: ns }, rules: [observers] });
  const roleRef = { apiGroup: 'rbac.authorization.k8s.io', kind: 'Role', name: 'launcher-observers' };
  add({ apiVersion: 'rbac.authorization.k8s.io/v1', kind: 'RoleBinding', metadata: { name: 'launcher-observers', namespace: ns }, roleRef, subjects });
  add(headlessService('launcher', 'control', AGENT_PORT));
  add({
    apiVersion: 'networking.k8s.io/v1',
    kind: 'NetworkPolicy',
    metadata: { name: 'launcher', namespace: ns },
    spec: {
      podSelector: { matchLabels: { app: 'launcher' } },
      policyTypes: ['Ingress'],
      ingress: [
        { from: [{ podSelector: { matchLabels: { app: 'orchestrator' } } }], ports: [{ port: AGENT_PORT }] },
        { from: [{ namespaceSelector: { matchLabels: { 'kubernetes.io/metadata.name': sandboxNs } }, podSelector: { matchLabels: { phase: 'fetch' } } }], ports: [{ port: ARCHIVE_PORT }] },
      ],
    },
  });
  const container = {
    name: 'launcher',
    image: config.image,
    imagePullPolicy: 'IfNotPresent',
    command: ['node', 'launcher/launcher.ts'],
    resources: AGENT_RESOURCES,
    env: launcherEnv(),
    ports: [{ name: 'control', containerPort: AGENT_PORT }, { name: 'archive', containerPort: ARCHIVE_PORT }],
    volumeMounts: [{ name: 'tls', mountPath: '/tls', readOnly: true }],
  };
  const pod = { serviceAccountName: 'launcher', enableServiceLinks: false, securityContext: { fsGroup: AGENT_USER_GROUP }, containers: [container], volumes: [tlsVolume('launcher')] };
  add(statefulSet('launcher', 1, pod));
}

function launcherEnv(): Env[] {
  const json = (setting: object | undefined, name: string) => (setting && Object.keys(setting).length ? [value(name, JSON.stringify(setting))] : []);
  return [
    value('ORCHESTRATOR', 'orchestrator-0'),
    value('OBSERVERS', 'judge-0'),
    value('FORGEJO_URL', `https://forgejo-0.forgejo.${ns}.svc`),
    value('CODE_REPO', 'factory/code'),
    value('SANDBOX_NAMESPACE', sandboxNs),
    ...(sandbox.runtimeClass ? [value('RUNTIME_CLASS', sandbox.runtimeClass)] : []),
    value('TTL_SECONDS', String(sandbox.ttlSeconds)),
    value('FETCH_IMAGE', sandbox.fetchImage),
    value('BUILD_IMAGE', sandbox.buildImage),
    ...(sandbox.runImage ? [value('RUN_IMAGE', sandbox.runImage)] : []),
    ...json(sandbox.env, 'SANDBOX_ENV'),
    ...json(sandbox.resources, 'SANDBOX_RESOURCES'),
    value('BUILD_COMMAND', sandbox.buildCommand),
    value('NPM_REGISTRY', `http://${npmCacheHost(ns)}:${NPM_CACHE_PORT}/`),
    value('RUN_COMMAND', sandbox.runCommand),
    { name: 'AGENTS_NAMESPACE', valueFrom: { fieldRef: { fieldPath: 'metadata.namespace' } } },
    { name: 'POD_IP', valueFrom: { fieldRef: { fieldPath: 'status.podIP' } } },
  ];
}

function prompts(): void {
  const files = readdirSync(PROMPT_DIR).filter((file) => file.endsWith('.md'));
  const base = Object.fromEntries(files.map((file) => [file, readFileSync(new URL(file, PROMPT_DIR), 'utf8')]));
  add({ apiVersion: 'v1', kind: 'ConfigMap', metadata: { name: 'prompts', namespace: ns }, data: promptsWith(base, extensions) });
}

function extensionTools(): void {
  for (const { name, tools } of withTools()) add({ apiVersion: 'v1', kind: 'ConfigMap', metadata: { name: toolsConfigMap(name), namespace: ns }, data: tools });
}

function agents(): void {
  const { roles } = config;
  const codeRepo = value('CODE_REPO_URL', `https://forgejo-0.forgejo.${ns}.svc/factory/code.git`);
  const coderUrls = Array.from({ length: replicasOf(roles.coder) }, (_, index) => agentUrl('coder', index)).join(',');
  const advisor = [value('ADVISOR_MODEL', roles.advisor.model), ...keyEnv(roles.advisor)];
  agent({
    role: 'orchestrator',
    port: 'a2a',
    prompts: true,
    env: [
      value('CALLERS', 'operator'),
      value('CODER_URLS', coderUrls),
      value('PLANNER_URL', agentUrl('planner', 0)),
      value('REVIEWER_URL', agentUrl('reviewer', 0)),
      value('INTEGRATOR_URL', agentUrl('integrator', 0)),
      value('JUDGE_URL', agentUrl('judge', 0)),
      value('LAUNCHER_URL', agentUrl('launcher', 0)),
      ...modelEnv(roles.orchestrator),
      ...advisor,
    ],
  });
  agent({ role: 'planner', port: 'a2a', prompts: true, env: [value('CALLERS', 'orchestrator,operator'), ...modelEnv(roles.planner), ...advisor] });
  agent({ role: 'coder', port: 'a2a', prompts: true, replicas: replicasOf(roles.coder), env: [value('CALLERS', 'orchestrator,coder'), codeRepo, value('INTEGRATOR_URL', agentUrl('integrator', 0)), ...modelEnv(roles.coder)] });
  const scenarios = value('SCENARIOS_REPO_URL', `https://forgejo-0.forgejo.${ns}.svc/factory/scenarios.git`);
  agent({ role: 'judge', port: 'https', command: ['node', 'agent/judge.ts'], env: [value('CALLERS', 'orchestrator'), scenarios, value('SANDBOX_NAMESPACE', sandboxNs), ...modelEnv(roles.judge)] });
  agent({ role: 'reviewer', port: 'https', prompts: true, command: ['node', 'agent/reviewer.ts'], env: [value('CALLERS', 'orchestrator'), codeRepo, ...modelEnv(roles.reviewer)] });
  // The note reviewer runs under truthiness, which keeps its stdout; PID 1's stdout is the container log.
  agent({ role: 'integrator', port: 'https', command: ['node', 'agent/integrator.ts'], env: [value('CALLERS', 'orchestrator,coder'), codeRepo, value('TRUTHINESS_REVIEWER', NOTE_REVIEWER), value('LLM_LOG', '/proc/1/fd/1'), ...advisor] });
  agent({ role: 'operator', command: ['sleep', 'infinity'], env: [value('ORCHESTRATOR_URL', agentUrl('orchestrator', 0)), value('PLANNER_URL', agentUrl('planner', 0))] });
}

// Agents push their model, tool, message and diff events to it and read its tuning; people reach it by port-forward.
function dashboard(): void {
  if (!config.dashboard) return;
  add(headlessService('dashboard', 'http', DASHBOARD_PORT));
  add(dashboardPolicy());
  const container = {
    name: 'dashboard',
    image: config.dashboard.image,
    imagePullPolicy: 'IfNotPresent',
    env: [value('PORT', String(DASHBOARD_PORT)), value('DATA_DIR', '/data')],
    ports: [{ name: 'http', containerPort: DASHBOARD_PORT }],
    readinessProbe: { tcpSocket: { port: 'http' } },
    resources: DASHBOARD_RESOURCES,
    volumeMounts: [{ name: 'data', mountPath: '/data' }],
  };
  const pod = { automountServiceAccountToken: false, enableServiceLinks: false, securityContext: { fsGroup: AGENT_USER_GROUP }, containers: [container] };
  add(statefulSet('dashboard', 1, pod, DASHBOARD_DATA_SIZE));
}

// Agents may only send events and read the tuning. Without Cilium there is no HTTP-level rule, so any pod in the
// namespace can also write the tuning.
function dashboardPolicy(): object {
  const metadata = { name: 'dashboard', namespace: ns };
  const dashboardPods = { matchLabels: { app: 'dashboard' } };
  if (sandbox.egress !== 'cilium') {
    const ingress = [{ from: [{ podSelector: {} }], ports: [{ port: DASHBOARD_PORT }] }];
    return { apiVersion: 'networking.k8s.io/v1', kind: 'NetworkPolicy', metadata, spec: { podSelector: dashboardPods, policyTypes: ['Ingress'], ingress } };
  }
  const http = [{ method: 'POST', path: '/api/events' }, { method: 'GET', path: '/api/tuning' }];
  const toPorts = [{ ports: [{ port: String(DASHBOARD_PORT), protocol: 'TCP' }], rules: { http } }];
  const ingress = [{ fromEndpoints: [{ matchLabels: { 'k8s:io.kubernetes.pod.namespace': ns } }], toPorts }];
  return { apiVersion: 'cilium.io/v2', kind: 'CiliumNetworkPolicy', metadata, spec: { endpointSelector: dashboardPods, ingress } };
}

function dashboardEnv(): Env[] {
  return config.dashboard ? [value('DASHBOARD_URL', `http://dashboard-0.dashboard.${ns}.svc:${DASHBOARD_PORT}`)] : [];
}

function providersEnv(): Env[] {
  if (!config.providers) return [];
  const providers: CustomProvider[] = Object.entries(config.providers).map(([id, { baseUrl, models }]) => {
    const apiKeyEnv = config.providerKeys[id];
    if (!apiKeyEnv) throw new Error(`providerKeys has no entry for provider ${id}`);
    // One key serves every factory; the namespace tells them apart in the provider's logs.
    return { id, baseUrl, apiKeyEnv, headers: { 'X-Caller-Namespace': ns }, models };
  });
  return [value('MODEL_PROVIDERS', JSON.stringify(providers))];
}

function agent({ role, env, replicas = 1, command, port, prompts: withPrompts }: AgentSpec): void {
  if (port) add(headlessService(role, port, AGENT_PORT));
  const mounts = [{ name: 'tls', mountPath: '/tls', readOnly: true }];
  const volumes: object[] = [tlsVolume(role)];
  if (port) mounts.push({ name: 'data', mountPath: '/data', readOnly: false });
  if (withPrompts) {
    mounts.push({ name: 'prompts', mountPath: '/prompts', readOnly: true });
    volumes.push({ name: 'prompts', configMap: { name: 'prompts' } });
  }
  // Under /app, next to the agent's code, so a tool module resolves the image's node_modules.
  if (!command) {
    for (const { name } of withTools()) {
      mounts.push({ name: `extension-${name}`, mountPath: `${EXTENSIONS_DIR}/${name}`, readOnly: true });
      volumes.push({ name: `extension-${name}`, configMap: { name: toolsConfigMap(name) } });
    }
  }
  const container = {
    name: 'agent',
    image: config.image,
    imagePullPolicy: 'IfNotPresent',
    ...(command && { command }),
    env: [{ name: 'POD_NAME', valueFrom: { fieldRef: { fieldPath: 'metadata.name' } } }, { name: 'NAMESPACE', valueFrom: { fieldRef: { fieldPath: 'metadata.namespace' } } }, ...dashboardEnv(), ...providersEnv(), ...env],
    ...(port && { ports: [{ name: port, containerPort: AGENT_PORT }], readinessProbe: { tcpSocket: { port } } }),
    volumeMounts: mounts,
    resources: AGENT_RESOURCES,
  };
  const pod = { automountServiceAccountToken: false, enableServiceLinks: false, securityContext: { fsGroup: AGENT_USER_GROUP }, containers: [container], volumes };
  add(statefulSet(role, replicas, pod, port ? AGENT_DATA_SIZE : undefined));
}

function modelEnv(role: Role): Env[] {
  const env = [value('MODEL', role.model), ...keyEnv(role)];
  if (role.contextTokens) env.push(value('CONTEXT_TOKENS', String(role.contextTokens)));
  return env;
}

function keyEnv({ model }: Role): Env[] {
  const provider = model.split('/')[0];
  const key = config.providerKeys[provider];
  if (!key) throw new Error(`providerKeys has no entry for provider ${provider} of model ${model}`);
  return [{ name: key, valueFrom: { secretKeyRef: { name: 'factory-keys', key } } }];
}

function withTools(): Extension[] {
  return extensions.filter((extension) => Object.keys(extension.tools).length > 0);
}

function toolsConfigMap(extension: string): string {
  return `extension-${extension}-tools`;
}

function statefulSet(name: string, replicas: number, pod: object, dataSize?: string): object {
  return {
    apiVersion: 'apps/v1',
    kind: 'StatefulSet',
    metadata: { name, namespace: ns },
    spec: {
      replicas,
      serviceName: name,
      selector: { matchLabels: { app: name } },
      template: { metadata: { labels: { app: name } }, spec: pod },
      ...(dataSize && {
        volumeClaimTemplates: [{ metadata: { name: 'data' }, spec: { accessModes: ['ReadWriteOnce'], resources: { requests: { storage: dataSize } } } }],
      }),
    },
  };
}

function headlessService(name: string, portName: string, port: number): object {
  return { apiVersion: 'v1', kind: 'Service', metadata: { name, namespace: ns }, spec: { clusterIP: 'None', selector: { app: name }, ports: [{ name: portName, port }] } };
}

function tlsVolume(role: string, usages = 'digital signature,client auth,server auth'): object {
  const attributes: Record<string, string> = {
    'csi.cert-manager.io/issuer-name': 'agents-ca',
    'csi.cert-manager.io/issuer-kind': 'Issuer',
    'csi.cert-manager.io/common-name': '${POD_NAME}',
    'csi.cert-manager.io/key-usages': usages,
  };
  if (role !== 'operator') attributes['csi.cert-manager.io/dns-names'] = `\${POD_NAME}.${role}.${ns}.svc`;
  return { name: 'tls', csi: { driver: 'csi.cert-manager.io', readOnly: true, volumeAttributes: attributes } };
}

function agentUrl(role: string, index: number): string {
  return `https://${role}-${index}.${role}.${ns}.svc:${AGENT_PORT}`;
}

function replicasOf(role: Role): number {
  return role.replicas ?? 1;
}

function value(name: string, text: string): Env {
  return { name, value: text };
}

function add(manifest: object): void {
  const { apiVersion, kind, metadata, ...rest } = manifest as { apiVersion: string; kind: string; metadata: object };
  objectCount += 1;
  new ApiObject(chart, `object-${objectCount}`, { apiVersion, kind, metadata, ...rest });
}

function readDeployFile(name: string): string {
  return readFileSync(new URL(name, import.meta.url), 'utf8');
}

function required(argument: string | undefined, usage: string): string {
  if (!argument) throw new Error(usage);
  return argument;
}
