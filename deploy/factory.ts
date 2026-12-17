// Usage: node deploy/factory.ts <factory.yaml>   prints the factory's manifests; pipe them to `kubectl apply -f -`.
import { readdirSync, readFileSync, realpathSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { ApiObject, App, Chart } from 'cdk8s';
import { parse } from 'yaml';
import { extensionManifests, loadExtension, mergeSandbox, promptsWith, sandboxEnvironment, type Extension } from './extensions.ts';
import { agentSpecs, type AgentSpec, type Env, type FactoryConfig, LAUNCHER_CALLER, providersEnv, quotaEnv, SANDBOX_OBSERVER, value } from './roles.ts';
import { NPM_CACHE_PORT, npmCacheHost, sandboxPolicies } from './sandbox-policies.ts';
import { AGENT_PORT, APP_PORT, ARCHIVE_PORT, BUILD_CACHE_CLAIM, NPM_CACHE_POD, roleOf } from '../launcher/sandbox.ts';

type PodEnv = { name: string; value?: string; valueFrom?: object };
type PodSpec = Omit<AgentSpec, 'port' | 'script'> & { port?: AgentSpec['port']; command?: string[] };

const FORGEJO_PORT = 443;
const AGENT_DATA_SIZE = '1Gi';
const FORGEJO_DATA_SIZE = '5Gi';
const NPM_CACHE_SIZE = '10Gi';
// shortcut: ReadWriteOnce holds every build on one node, as on single-node k3s; a multi-node cluster needs a ReadWriteMany class.
const BUILD_CACHE_SIZE = '20Gi';
const AGENT_RESOURCES = { requests: { cpu: '100m', memory: '256Mi' }, limits: { memory: '2Gi' } };
const NPM_CACHE_IMAGE = 'verdaccio/verdaccio:7.2.0';
const AGENT_USER_GROUP = 1000;
const CA_VALIDITY = '87600h';
const PROMPT_DIR = new URL('../agent/prompts/', import.meta.url);
// Must match EXTENSIONS_DIR in agent/agent.ts.
const EXTENSIONS_DIR = '/app/extensions';
const AGENTS_LABEL = 'factory.example/agents';
const SANDBOXES_LABEL = 'factory.example/sandboxes';
const OWNER_LABEL = 'factory.example/agents-namespace';
const RUNTIME_LABEL = 'factory.example/runtime-class';

const configFile = required(process.argv[2], 'usage: node deploy/factory.ts <factory.yaml>');
const config = parse(readFileSync(configFile, 'utf8')) as FactoryConfig;
quotaEnv(config);
const gitHost = config.git ?? 'forgejo';
if (gitHost !== 'forgejo' && gitHost !== 'bare') throw new Error(`git must be forgejo or bare, got ${JSON.stringify(gitHost)}`);
const extensions = (config.extensions ?? []).map((dir) => loadExtension(resolve(dirname(realpathSync(configFile)), dir)));
// Kubernetes renders the sandbox network policy from egress, so it must be set here or by an extension.
const egress = config.sandbox?.egress ?? extensions.map((extension) => extension.sandbox.egress).findLast((setting) => setting !== undefined);
if (!egress) throw new Error('sandbox.egress is required for Kubernetes: set it to cilium or open in the factory file or an extension');
const sandbox = mergeSandbox(config.sandbox ?? {}, extensions);
const app = new App();
const chart = new Chart(app, config.name);
const ns = config.name;
const sandboxNs = `${ns}-sandboxes`;
let objectCount = 0;

namespaces();
certificateAuthority();
forgejo();
for (const manifest of sandboxPolicies(ns, sandboxNs, egress, sandbox.allowedHosts)) add(manifest);
npmCache();
launcher();
prompts();
agents();
viewerAccess();
extensionTools();
for (const manifest of extensionManifests(extensions, { agents: ns, sandboxes: sandboxNs })) add(manifest);
process.stdout.write(app.synthYaml());

function namespaces(): void {
  add({ apiVersion: 'v1', kind: 'Namespace', metadata: { name: ns, labels: { [AGENTS_LABEL]: 'true' } } });
  const sandboxLabels: Record<string, string> = { [SANDBOXES_LABEL]: 'true', [OWNER_LABEL]: ns };
  if (sandbox.runtimeClass) sandboxLabels[RUNTIME_LABEL] = sandbox.runtimeClass;
  add({ apiVersion: 'v1', kind: 'Namespace', metadata: { name: sandboxNs, labels: sandboxLabels } });
  const cacheSpec = { accessModes: ['ReadWriteOnce'], resources: { requests: { storage: BUILD_CACHE_SIZE } } };
  add({ apiVersion: 'v1', kind: 'PersistentVolumeClaim', metadata: { name: BUILD_CACHE_CLAIM, namespace: sandboxNs }, spec: cacheSpec });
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
  const forgejoContainer = {
    name: 'forgejo',
    image: 'codeberg.org/forgejo/forgejo:17.0.3',
    env: Object.entries(settings).map(([key, value]) => ({ name: `FORGEJO__${key}`, value })),
    volumeMounts: [{ name: 'data', mountPath: '/data' }],
  };
  // The bare git host listens on its default port, Forgejo's behind the proxy, on localhost only.
  const bareContainer = {
    name: 'forgejo',
    image: config.image,
    imagePullPolicy: 'IfNotPresent',
    command: ['node', 'deploy/git-host.ts'],
    env: [{ name: 'GIT_DATA', value: '/data/git' }],
    volumeMounts: [{ name: 'data', mountPath: '/data' }],
  };
  const containers = [
    gitHost === 'bare' ? bareContainer : forgejoContainer,
    {
      name: 'proxy',
      image: 'nginx:1.31-alpine',
      ports: [{ name: 'https', containerPort: FORGEJO_PORT }],
      command: ['sh', '-c', readDeployFile('forgejo-proxy.sh')],
      volumeMounts: [
        { name: 'proxy-config', mountPath: '/etc/nginx/nginx.conf', subPath: 'nginx.conf', readOnly: true },
        { name: 'tls', mountPath: '/tls', readOnly: true },
      ],
    },
  ];
  const volumes = [{ name: 'proxy-config', configMap: { name: 'forgejo-proxy' } }, tlsVolume('forgejo', 'digital signature,server auth')];
  const security = gitHost === 'bare' ? { securityContext: { fsGroup: AGENT_USER_GROUP } } : {};
  add(statefulSet('forgejo', 1, { automountServiceAccountToken: false, enableServiceLinks: false, ...security, containers, volumes }, FORGEJO_DATA_SIZE));
}

// Packages fetched once from the npm registry and kept; publishing is closed, so a build cannot plant a package for another. Browser inspections install their driver through it too.
function npmCache(): void {
  add({ apiVersion: 'v1', kind: 'ConfigMap', metadata: { name: 'npm-cache', namespace: ns }, data: { 'config.yaml': readDeployFile('npm-cache.yaml') } });
  add(headlessService('npm-cache', 'npm', NPM_CACHE_PORT));
  const installers = { namespaceSelector: { matchLabels: { 'kubernetes.io/metadata.name': sandboxNs } }, podSelector: { matchExpressions: [{ key: 'phase', operator: 'In', values: ['build', 'inspect'] }] } };
  add({
    apiVersion: 'networking.k8s.io/v1',
    kind: 'NetworkPolicy',
    metadata: { name: 'npm-cache', namespace: ns },
    spec: { podSelector: { matchLabels: NPM_CACHE_POD }, policyTypes: ['Ingress'], ingress: [{ from: [installers], ports: [{ port: NPM_CACHE_PORT }] }] },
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
  const observers = { apiGroups: ['apps'], resources: ['statefulsets'], resourceNames: [roleOf(SANDBOX_OBSERVER)], verbs: ['get'] };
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

function launcherEnv(): PodEnv[] {
  return [
    value('ORCHESTRATOR', LAUNCHER_CALLER),
    value('OBSERVERS', SANDBOX_OBSERVER),
    value('FORGEJO_URL', `https://forgejo-0.forgejo.${ns}.svc`),
    value('CODE_REPO', 'factory/code'),
    value('SANDBOX_NAMESPACE', sandboxNs),
    ...(sandbox.runtimeClass ? [value('RUNTIME_CLASS', sandbox.runtimeClass)] : []),
    ...Object.entries(sandboxEnvironment(sandbox)).map(([name, setting]) => value(name, setting)),
    value('NPM_REGISTRY', `http://${npmCacheHost(ns)}:${NPM_CACHE_PORT}/`),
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
  const addresses = {
    agentUrl,
    codeRepo: `https://forgejo-0.forgejo.${ns}.svc/factory/code.git`,
    scenariosRepo: `https://forgejo-0.forgejo.${ns}.svc/factory/scenarios.git`,
    sandboxAddressPattern: `^sb-[a-z0-9-]+\\.${sandboxNs}\\.svc:${APP_PORT}$`,
  };
  for (const { script, ...spec } of agentSpecs(config, addresses)) {
    const selfUrl = spec.port === 'a2a' ? [value('AGENT_URL', `https://$(POD_NAME).${spec.role}.${ns}.svc:${AGENT_PORT}`)] : [];
    agent({ ...spec, env: [...selfUrl, ...spec.env], ...(script && { command: ['node', script] }) });
  }
  agent({ role: 'operator', command: ['sleep', 'infinity'], env: [value('ORCHESTRATOR_URL', agentUrl('orchestrator', 0)), value('PLANNER_URL', agentUrl('planner', 0))] });
}

// The factories view reads pod states and the logs of agents and sandboxes; its service account must match viewer/viewer.yaml.
function viewerAccess(): void {
  const subjects = [{ kind: 'ServiceAccount', name: 'viewer', namespace: 'factory-viewer' }];
  const roleRef = { apiGroup: 'rbac.authorization.k8s.io', kind: 'Role', name: 'viewer' };
  const readable = { [ns]: ['pods', 'pods/log'], [sandboxNs]: ['pods', 'pods/log'] };
  for (const [namespace, resources] of Object.entries(readable)) {
    const metadata = { name: 'viewer', namespace };
    add({ apiVersion: 'rbac.authorization.k8s.io/v1', kind: 'Role', metadata, rules: [{ apiGroups: [''], resources, verbs: ['get', 'list'] }] });
    add({ apiVersion: 'rbac.authorization.k8s.io/v1', kind: 'RoleBinding', metadata, roleRef, subjects });
  }
}

function agent({ role, env, replicas = 1, command, port, prompts: withPrompts }: PodSpec): void {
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
    env: [{ name: 'POD_NAME', valueFrom: { fieldRef: { fieldPath: 'metadata.name' } } }, { name: 'NAMESPACE', valueFrom: { fieldRef: { fieldPath: 'metadata.namespace' } } }, ...[...providersEnv(config), ...env].map(podEnv)],
    ...(port && { ports: [{ name: port, containerPort: AGENT_PORT }], readinessProbe: { tcpSocket: { port } } }),
    volumeMounts: mounts,
    resources: AGENT_RESOURCES,
  };
  const pod = { automountServiceAccountToken: false, enableServiceLinks: false, securityContext: { fsGroup: AGENT_USER_GROUP }, containers: [container], volumes };
  add(statefulSet(role, replicas, pod, port ? AGENT_DATA_SIZE : undefined));
}

// Credentials come from the factory-keys Secret.
function podEnv(entry: Env): PodEnv {
  return entry.secret ? { name: entry.name, valueFrom: { secretKeyRef: { name: 'factory-keys', key: entry.name } } } : entry;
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
