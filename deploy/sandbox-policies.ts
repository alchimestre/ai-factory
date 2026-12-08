const ARCHIVE_PORT = 8080;
const DNS_PORT = 53;
const HTTPS_PORT = 443;
const PACKAGE_REGISTRY = 'registry.npmjs.org';

// Network and RBAC objects of a factory's sandbox namespace. `cilium` limits builds to the package registry;
// `open` lets builds reach any HTTPS host, the most a standard NetworkPolicy can express.
export function sandboxPolicies(agentsNs: string, sandboxNs: string, egress: 'cilium' | 'open'): object[] {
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
    egress === 'cilium' ? ciliumBuildEgress(metadata('build-registry-only')) : openBuildEgress(metadata('build-https')),
    ...launcherAccess(agentsNs, sandboxNs),
  ];
}

function ciliumBuildEgress(metadata: object): object {
  return {
    apiVersion: 'cilium.io/v2',
    kind: 'CiliumNetworkPolicy',
    metadata,
    spec: {
      endpointSelector: { matchLabels: { phase: 'build' } },
      egress: [
        {
          toEndpoints: [{ matchLabels: { 'k8s:io.kubernetes.pod.namespace': 'kube-system', 'k8s-app': 'kube-dns' } }],
          toPorts: [{ ports: [{ port: String(DNS_PORT), protocol: 'ANY' }], rules: { dns: [{ matchName: PACKAGE_REGISTRY }] } }],
        },
        { toFQDNs: [{ matchName: PACKAGE_REGISTRY }], toPorts: [{ ports: [{ port: String(HTTPS_PORT), protocol: 'TCP' }] }] },
      ],
    },
  };
}

function openBuildEgress(metadata: object): object {
  const dns = { namespaceSelector: { matchLabels: { 'kubernetes.io/metadata.name': 'kube-system' } }, podSelector: { matchLabels: { 'k8s-app': 'kube-dns' } } };
  return {
    apiVersion: 'networking.k8s.io/v1',
    kind: 'NetworkPolicy',
    metadata,
    spec: {
      podSelector: { matchLabels: { phase: 'build' } },
      policyTypes: ['Egress'],
      egress: [
        { to: [dns], ports: [{ port: DNS_PORT, protocol: 'UDP' }, { port: DNS_PORT, protocol: 'TCP' }] },
        { ports: [{ port: HTTPS_PORT, protocol: 'TCP' }] },
      ],
    },
  };
}

function launcherAccess(agentsNs: string, sandboxNs: string): object[] {
  const rules = [
    { apiGroups: [''], resources: ['persistentvolumeclaims', 'pods', 'services'], verbs: ['create', 'get', 'list', 'delete'] },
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
