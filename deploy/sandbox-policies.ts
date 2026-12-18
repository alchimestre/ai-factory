import { ARCHIVE_PORT, DNS_PORT, KUBE_DNS_PEER, NPM_CACHE_POD, RENDER_LABEL, npmCachePeer } from '../launcher/sandbox.ts';

const HTTPS_PORT = 443;
export const NPM_CACHE_PORT = 4873;

// Network and RBAC objects of a factory's sandbox namespace. `cilium` limits builds to the factory's npm cache and `allowedHosts`;
// `open` lets builds reach any HTTPS host, the most a standard NetworkPolicy can express, so `allowedHosts` is already covered.
export function sandboxPolicies(agentsNs: string, sandboxNs: string, egress: 'cilium' | 'open', allowedHosts: string[] = []): object[] {
  const metadata = (name: string) => ({ name, namespace: sandboxNs });
  const launcherPods = { namespaceSelector: { matchLabels: { 'kubernetes.io/metadata.name': agentsNs } }, podSelector: { matchLabels: { app: 'launcher' } } };
  return [
    { apiVersion: 'networking.k8s.io/v1', kind: 'NetworkPolicy', metadata: metadata('deny-all'), spec: { podSelector: {}, policyTypes: ['Ingress', 'Egress'] } },
    {
      apiVersion: 'networking.k8s.io/v1',
      kind: 'NetworkPolicy',
      metadata: metadata('fetch-from-launcher'),
      spec: { podSelector: { matchLabels: { phase: 'fetch' } }, policyTypes: ['Egress'], egress: [{ to: [launcherPods], ports: [{ port: ARCHIVE_PORT }] }] },
    },
    egress === 'cilium' ? ciliumBuildEgress(metadata('build-registry-only'), agentsNs, allowedHosts) : openBuildEgress(metadata('build-https'), agentsNs),
    renderEgress(metadata('render-egress'), agentsNs),
    ...launcherAccess(agentsNs, sandboxNs),
  ];
}

// The renderer sits in the app's pod, which only sandboxes asked to render label: it loads the app over loopback, so its egress reaches only cluster DNS and the npm cache, nothing else.
// Ingress on the render port is granted per sandbox, to the judge only, by the same policy as the app port (observerPolicy).
export function renderEgress(metadata: object, agentsNs: string): object {
  return {
    apiVersion: 'networking.k8s.io/v1',
    kind: 'NetworkPolicy',
    metadata,
    spec: {
      podSelector: { matchLabels: { phase: 'run', [RENDER_LABEL]: 'true' } },
      policyTypes: ['Egress'],
      egress: [
        { to: [KUBE_DNS_PEER], ports: [{ port: DNS_PORT, protocol: 'UDP' }, { port: DNS_PORT, protocol: 'TCP' }] },
        { to: [npmCachePeer(agentsNs)], ports: [{ port: NPM_CACHE_PORT, protocol: 'TCP' }] },
      ],
    },
  };
}

// Builds take packages through the factory's pull-through cache; they cannot publish to it, so one build cannot poison another.
export function npmCacheHost(agentsNs: string): string {
  return `npm-cache.${agentsNs}.svc.cluster.local`;
}

function ciliumBuildEgress(metadata: object, agentsNs: string, allowedHosts: string[]): object {
  return {
    apiVersion: 'cilium.io/v2',
    kind: 'CiliumNetworkPolicy',
    metadata,
    spec: {
      endpointSelector: { matchLabels: { phase: 'build' } },
      egress: [
        {
          toEndpoints: [{ matchLabels: { 'k8s:io.kubernetes.pod.namespace': 'kube-system', 'k8s-app': 'kube-dns' } }],
          toPorts: [{ ports: [{ port: String(DNS_PORT), protocol: 'ANY' }], rules: { dns: [{ matchName: npmCacheHost(agentsNs) }, ...allowedHosts.map((host) => ({ matchName: host }))] } }],
        },
        {
          toEndpoints: [{ matchLabels: { 'k8s:io.kubernetes.pod.namespace': agentsNs, ...NPM_CACHE_POD } }],
          toPorts: [{ ports: [{ port: String(NPM_CACHE_PORT), protocol: 'TCP' }] }],
        },
        ...(allowedHosts.length ? [{ toFQDNs: allowedHosts.map((host) => ({ matchName: host })), toPorts: [{ ports: [{ port: String(HTTPS_PORT), protocol: 'TCP' }] }] }] : []),
      ],
    },
  };
}

function openBuildEgress(metadata: object, agentsNs: string): object {
  return {
    apiVersion: 'networking.k8s.io/v1',
    kind: 'NetworkPolicy',
    metadata,
    spec: {
      podSelector: { matchLabels: { phase: 'build' } },
      policyTypes: ['Egress'],
      egress: [
        { to: [KUBE_DNS_PEER], ports: [{ port: DNS_PORT, protocol: 'UDP' }, { port: DNS_PORT, protocol: 'TCP' }] },
        { ports: [{ port: HTTPS_PORT, protocol: 'TCP' }] },
        { to: [npmCachePeer(agentsNs)], ports: [{ port: NPM_CACHE_PORT, protocol: 'TCP' }] },
      ],
    },
  };
}

function launcherAccess(agentsNs: string, sandboxNs: string): object[] {
  const rules = [
    { apiGroups: [''], resources: ['persistentvolumeclaims', 'pods', 'services'], verbs: ['create', 'get', 'list', 'delete'] },
    { apiGroups: [''], resources: ['pods/log'], verbs: ['get'] },
    { apiGroups: ['batch'], resources: ['jobs'], verbs: ['create', 'get', 'list', 'delete'] },
    { apiGroups: ['networking.k8s.io'], resources: ['networkpolicies'], verbs: ['create', 'get', 'list', 'delete'] },
  ];
  const metadata = { name: 'launcher', namespace: sandboxNs };
  return [
    { apiVersion: 'rbac.authorization.k8s.io/v1', kind: 'Role', metadata, rules },
    {
      apiVersion: 'rbac.authorization.k8s.io/v1',
      kind: 'RoleBinding',
      metadata,
      roleRef: { apiGroup: 'rbac.authorization.k8s.io', kind: 'Role', name: 'launcher' },
      subjects: [{ kind: 'ServiceAccount', name: 'launcher', namespace: agentsNs }],
    },
  ];
}
