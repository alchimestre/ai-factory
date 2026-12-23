import { SHA_PATTERN } from '../agent/shared.ts';
import { browserCommand, DEFAULT_BROWSER_IMAGE } from './inspection.ts';
import { renderEnv } from './renderer.ts';

export const SANDBOX_LABEL = 'factory.example/sandbox';
export const APP_PORT = 8080;
// The renderer sidecar's port inside the sandbox.
export const RENDER_PORT = 8090;
// Marks the run pod of a sandbox that has a renderer, so the renderer's egress policy finds it.
export const RENDER_LABEL = 'factory.example/render';
// Marks the objects of a second app on a sandbox's build with that sandbox, so they are removed with it.
export const OWNER_LABEL = 'factory.example/owner';
// The launcher's archive port (sandbox fetch jobs read from it); its control port is AGENT_PORT.
export const ARCHIVE_PORT = 8080;
export const DNS_PORT = 53;
export const DEFAULT_TTL_SECONDS = 7_200;
export const MS_PER_SECOND = 1_000;
// How long a renderer that has not answered is given, counted from the moment the app answered.
export const RENDERER_GRACE_MS = 90_000;
const DEFAULT_RESOURCES = { requests: { cpu: '250m', memory: '256Mi' }, limits: { cpu: '2', memory: '2Gi' } };
const MILLICPUS_PER_CPU = 1_000;

const ANNOTATION_PREFIX = 'factory.example/';
const SHA_PREFIX_LENGTH = 12;
const WORK_CLAIM_SIZE = '1Gi';
const WORK_DIR = '/work';
export const FETCH_DEADLINE_SECONDS = 300;
export const BUILD_DEADLINE_SECONDS = 1800;
const REPO_BUILD_SCRIPT = 'factory/build';
const REPO_RUN_SCRIPT = 'factory/run';
const BUILD_LOG_FILE = '/tmp/build.log';
// Kubernetes truncates a termination message at 4096 bytes.
export const BUILD_LOG_TAIL_BYTES = 4000;
// Fetch extracts as this uid, so the build (same uid) can write what fetch left; must match the build image's USER.
export const SANDBOX_UID = 1000;
// Where builds find `${BUILD_CACHE}`: a Docker volume locally, the claim below on Kubernetes, shared by every build of a factory.
export const CACHE_DIR = '/build-cache';
export const BUILD_CACHE_CLAIM = 'build-cache';

// The base commit is extracted beside the work tree, so the files that differ from it are the change under test; it is removed before anything else runs.
export const BASE_DIR = '.factory-base';
// The mutation command reads the changed files, one path per line, from the file this variable names.
const CHANGED_FILES = '/tmp/changed-files';
const FIND_CHANGED = `if [ -d ${BASE_DIR} ]; then find . -path ./${BASE_DIR} -prune -o -type f -print | while IFS= read -r file; do cmp -s "$file" "${BASE_DIR}/$file" 2>/dev/null || echo "\${file#./}"; done > ${CHANGED_FILES}; rm -rf ${BASE_DIR}; else : > ${CHANGED_FILES}; fi`;

type PhaseState = 'running' | 'succeeded' | 'failed';
type RunState = 'starting' | 'ready' | 'none' | 'failed';
export type Action = 'fetch' | 'build' | 'run' | 'destroy' | null;
export type Status = 'fetching' | 'building' | 'starting' | 'ready' | 'built' | 'failed' | 'destroying';

export interface Sandbox {
  id: string;
  sha: string;
  base?: string;
  observer: string;
  expiresAt: number;
  render?: boolean;
  deleting?: boolean;
  fetch?: PhaseState;
  build?: PhaseState;
  run?: RunState;
}

export interface SandboxConfig {
  runtimeClass?: string;
  fetchImage: string;
  buildImage: string;
  runImage?: string;
  browserImage?: string;
  buildCommand: string;
  mutationCommand?: string;
  runCommand: string;
  npmRegistry: string;
  env?: Record<string, string>;
  resources?: object;
  buildDeadlineSeconds?: number;
}

interface Condition { type: string; status: string; reason?: string; lastTransitionTime?: string }
interface ContainerStatus { name?: string; ready?: boolean; state?: { terminated?: { message?: string; reason?: string; exitCode?: number } } }
export interface KubeObject {
  metadata: { name: string; labels?: Record<string, string>; annotations?: Record<string, string>; deletionTimestamp?: string };
  status?: { phase?: string; active?: number; podIP?: string; startTime?: string; conditions?: Condition[]; containerStatuses?: ContainerStatus[] };
}

// One line of build output and when it arrived (ms since the epoch).
export type TimedLine = { at: number; line: string };
// What a build stopped by its deadline leaves: the deadline, when the build started and stopped, its timed lines and the log tail to show.
export type DeadlineStop = { seconds: number; startMs: number; stopMs: number; lines: TimedLine[]; tail: string };

// The coder's view of a deadline stop: how long the build had been quiet, its last line, then the log tail.
export function deadlineReport({ seconds, startMs, stopMs, lines, tail }: DeadlineStop): string {
  const last = lines.at(-1);
  const quiet = Math.floor((stopMs - (last?.at ?? startMs)) / MS_PER_SECOND);
  return `Build stopped at the ${Math.trunc(seconds)} s deadline; the last output came ${quiet} s before the stop:\n${last?.line ?? ''}\n${tail}`;
}

const LOG_TIMESTAMP = /^(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d)(?:\.(\d+))?Z (.*)$/;

// A pod log read with timestamps=true: each line starts with an RFC 3339 time. Lines without one are skipped.
export function timedLines(log: string): TimedLine[] {
  const lines: TimedLine[] = [];
  for (const text of log.split('\n')) {
    const match = LOG_TIMESTAMP.exec(text);
    if (match) lines.push({ at: Date.parse(`${match[1]}.${(match[2] ?? '').padEnd(3, '0').slice(0, 3)}Z`), line: match[3] });
  }
  return lines;
}

// The deadline stop of a build Job, from its pod log (read with timestamps).
export function deadlineStop(job: KubeObject, podLog: string, seconds: number): DeadlineStop {
  const lines = timedLines(podLog);
  const failed = (job.status?.conditions ?? []).find((c) => c.type === 'Failed' && c.reason === 'DeadlineExceeded');
  const tail = Buffer.from(lines.map((l) => l.line).join('\n')).subarray(-BUILD_LOG_TAIL_BYTES).toString('utf8');
  const stopMs = Date.parse(failed?.lastTransitionTime ?? '') || Date.now();
  const startMs = Date.parse(job.status?.startTime ?? '') || stopMs;
  return { seconds, startMs, stopMs, lines, tail };
}

// What enforcing a build deadline needs from the cluster and the clock.
export interface DeadlineDeps {
  now: () => number;
  seconds: number;
  readLog: (podName: string) => Promise<string>;
  deleteJob: (jobName: string) => Promise<void>;
}

// Stops a build Job that ran past its deadline while its pod and log still exist, and keeps the report in memory (per sandbox id).
// Returns the report once the build was stopped, undefined while it is within its deadline.
export function enforceBuildDeadline(kept: Map<string, Promise<string>>, id: string, job: KubeObject | undefined, pods: KubeObject[], deps: DeadlineDeps): Promise<string> | undefined {
  const existing = kept.get(id);
  if (existing) return existing;
  const startMs = Date.parse(job?.status?.startTime ?? '');
  if (!job || Number.isNaN(startMs) || jobState(job) !== 'running' || !((job.status?.active ?? 0) >= 1)) return undefined;
  const stopMs = deps.now();
  if (!(stopMs - startMs > deps.seconds * MS_PER_SECOND)) return undefined;
  const pod = pods.find((candidate) => candidate.metadata.labels?.phase === 'build');
  const report = (async () => {
    const podLog = pod ? await deps.readLog(pod.metadata.name).catch(() => '') : '';
    await deps.deleteJob(job.metadata.name).catch(() => undefined);
    return deadlineReport({ ...deadlineStop(job, podLog, deps.seconds), stopMs });
  })();
  kept.set(id, report);
  return report;
}

// The Job's own deadline is only a backstop for a launcher that restarted.
export const BUILD_BACKSTOP_SECONDS = 60;
const TAG_PATTERN = /^[a-z0-9]+(-[a-z0-9]+)*$/;
export const MAX_TAG_LENGTH = 20;

export function validateTag(tag: string): void {
  if (typeof tag !== 'string' || tag.length < 1 || tag.length > MAX_TAG_LENGTH || !TAG_PATTERN.test(tag)) {
    throw new Error(`invalid sandbox tag ${JSON.stringify(tag)}: use 1-${MAX_TAG_LENGTH} lowercase letters, digits and single dashes`);
  }
}

// The first reason a start request is refused, or undefined when it is valid.
export function startError({ sha, observer, tag, base }: { sha?: string; observer?: string; tag?: string; base?: string }, observers: ReadonlySet<string>): string | undefined {
  if (!sha || !SHA_PATTERN.test(sha)) return 'sha must be a full 40-character commit id';
  if (base !== undefined && !SHA_PATTERN.test(base)) return 'base must be a full 40-character commit id';
  if (!observer || !observers.has(observer)) return `observer ${observer} is not allowed`;
  if (tag === undefined) return undefined;
  try {
    validateTag(tag);
  } catch (error) {
    return (error as Error).message;
  }
  return undefined;
}

// The Kubernetes API paths of the sandbox namespace's collections.
export function kubePaths(namespace: string) {
  return {
    claim: `/api/v1/namespaces/${namespace}/persistentvolumeclaims`,
    job: `/apis/batch/v1/namespaces/${namespace}/jobs`,
    pod: `/api/v1/namespaces/${namespace}/pods`,
    service: `/api/v1/namespaces/${namespace}/services`,
    policy: `/apis/networking.k8s.io/v1/namespaces/${namespace}/networkpolicies`,
  };
}

// Default ndots 5 sends search-domain lookups first; Cilium's DNS proxy refuses them and musl gives up.
export const NDOTS_DNS_CONFIG = { options: [{ name: 'ndots', value: '1' }] };

// Peers that network policies name: the cluster DNS and the factory's npm cache.
export const KUBE_DNS_PEER = { namespaceSelector: { matchLabels: { 'kubernetes.io/metadata.name': 'kube-system' } }, podSelector: { matchLabels: { 'k8s-app': 'kube-dns' } } };
export const NPM_CACHE_POD = { app: 'npm-cache' };
export function npmCachePeer(namespace: string) {
  return { namespaceSelector: { matchLabels: { 'kubernetes.io/metadata.name': namespace } }, podSelector: { matchLabels: NPM_CACHE_POD } };
}

// The 409 text of an inspection asked of a sandbox whose app is not serving, on both platforms.
export const HTTP_NOT_SERVING = 409;
export const notServingMessage = (id: string): string => `sandbox ${id} is not serving`;

// A Kubernetes service name is a DNS label.
const MAX_DNS_LABEL_LENGTH = 63;

// A second app on sandbox `id`'s build: it gets fresh app state, with no second build.
export const appIdOf = (id: string, name: string): string => `${id}-app-${name}`;

export function appError(id: string, name: string): string | undefined {
  try {
    validateTag(name);
  } catch (error) {
    return (error as Error).message;
  }
  const appId = appIdOf(id, name);
  return appId.length > MAX_DNS_LABEL_LENGTH ? `app id ${appId} is longer than ${MAX_DNS_LABEL_LENGTH} characters` : undefined;
}

export function sandboxId(sha: string, observer: string, tag?: string): string {
  const base = `sb-${sha.slice(0, SHA_PREFIX_LENGTH)}-${observer}`;
  return tag === undefined ? base : `${base}-${tag}`;
}

export function address(id: string, namespace: string): string {
  return `${id}.${namespace}.svc:${APP_PORT}`;
}

export function renderAddress(id: string, namespace: string): string {
  return `${id}.${namespace}.svc:${RENDER_PORT}`;
}

export function roleOf(agent: string): string {
  return agent.replace(/-\d+$/, '');
}

export function nextAction(sandbox: Omit<Sandbox, 'id' | 'sha' | 'observer'>, now: number): Action {
  if (sandbox.deleting || now >= sandbox.expiresAt) return 'destroy';
  if (!sandbox.fetch) return 'fetch';
  if (sandbox.fetch !== 'succeeded') return null;
  if (!sandbox.build) return 'build';
  if (sandbox.build !== 'succeeded') return null;
  return sandbox.run ? null : 'run';
}

export function sandboxStatus(sandbox: Partial<Sandbox>): Status {
  if (sandbox.deleting) return 'destroying';
  if (sandbox.fetch === 'failed' || sandbox.build === 'failed' || sandbox.run === 'failed') return 'failed';
  if (sandbox.run === 'ready') return 'ready';
  if (sandbox.run === 'none') return 'built';
  if (sandbox.run) return 'starting';
  if (sandbox.build) return 'building';
  return 'fetching';
}

export function observe(claim: KubeObject, jobsByName: Map<string, KubeObject>, podsByName: Map<string, KubeObject>): Sandbox {
  const id = claim.metadata.name;
  const annotations = claim.metadata.annotations ?? {};
  return {
    id,
    sha: annotations[`${ANNOTATION_PREFIX}sha`] ?? '',
    observer: annotations[`${ANNOTATION_PREFIX}observer`] ?? '',
    base: annotations[`${ANNOTATION_PREFIX}base`],
    ...(annotations[`${ANNOTATION_PREFIX}render`] === 'true' && { render: true }),
    expiresAt: Number(annotations[`${ANNOTATION_PREFIX}expires-at`]),
    deleting: Boolean(claim.metadata.deletionTimestamp),
    fetch: jobState(jobsByName.get(`${id}-fetch`)),
    build: jobState(jobsByName.get(`${id}-build`)),
    run: podState(podsByName.get(`${id}-run`)),
  };
}

export function jobState(job: KubeObject | undefined): PhaseState | undefined {
  if (!job) return undefined;
  const conditions = job.status?.conditions ?? [];
  const holds = (type: string) => conditions.some((c) => c.type === type && c.status === 'True');
  if (holds('Complete')) return 'succeeded';
  if (holds('Failed')) return 'failed';
  return 'running';
}

// A job the cluster stopped for reaching its activeDeadlineSeconds.
export function deadlineExceeded(job: KubeObject): boolean {
  return (job.status?.conditions ?? []).some((c) => c.type === 'Failed' && c.status === 'True' && c.reason === 'DeadlineExceeded');
}

// The app container's own readiness decides: a renderer beside it that is not ready keeps the pod itself from being Ready.
export function podState(pod: KubeObject | undefined): RunState | undefined {
  if (!pod) return undefined;
  if (pod.status?.phase === 'Succeeded') return 'none';
  if (pod.status?.phase === 'Failed') return 'failed';
  const app = (pod.status?.containerStatuses ?? []).find((status) => status.name === 'app');
  const ready = app ? app.ready === true : (pod.status?.conditions ?? []).some((c) => c.type === 'Ready' && c.status === 'True');
  return ready ? 'ready' : 'starting';
}

export type RendererState = 'answered' | 'failed' | 'waiting';

// The renderer container of a run pod: failed when it exited, or when it has not answered `graceMs` after the app did.
export function rendererState(pod: KubeObject | undefined, appReadyAt: number | undefined, now: number, graceMs: number): RendererState {
  const render = (pod?.status?.containerStatuses ?? []).find((status) => status.name === 'render');
  if (render?.state?.terminated) return 'failed';
  if (render?.ready === true) return 'answered';
  return appReadyAt !== undefined && now - appReadyAt >= graceMs ? 'failed' : 'waiting';
}

// The end of the failed phase's log: the build's tail, or the app's last output when it exits at start.
export function failureLog(pods: KubeObject[], phases: Record<string, string | undefined>, deadline?: DeadlineStop): string | undefined {
  const failed = Object.entries(phases).find(([, state]) => state === 'failed')?.[0];
  if (deadline && failed === 'build') return deadlineReport(deadline);
  const pod = pods.find((candidate) => candidate.metadata.labels?.phase === failed);
  const terminated = pod?.status?.containerStatuses?.[0]?.state?.terminated;
  if (terminated && !terminated.message) return `${failed} container ended: ${terminated.reason}, exit code ${terminated.exitCode} (no output was kept)`;
  return terminated?.message;
}

export function workClaim(id: string, sha: string, observer: string, expiresAt: number, base?: string, render?: boolean) {
  return {
    apiVersion: 'v1',
    kind: 'PersistentVolumeClaim',
    metadata: {
      name: id,
      labels: labels(id),
      annotations: {
        [`${ANNOTATION_PREFIX}sha`]: sha,
        [`${ANNOTATION_PREFIX}observer`]: observer,
        [`${ANNOTATION_PREFIX}expires-at`]: String(expiresAt),
        ...(base && { [`${ANNOTATION_PREFIX}base`]: base }),
        ...(render && { [`${ANNOTATION_PREFIX}render`]: 'true' }),
      },
    },
    spec: { accessModes: ['ReadWriteOnce'], resources: { requests: { storage: WORK_CLAIM_SIZE } } },
  };
}

// `archiveUrl` issues a one-use download address for a commit. The base commit is fetched only for a factory that has a mutation command to use it.
export function fetchJob({ id, sha, base }: Pick<Sandbox, 'id' | 'sha' | 'base'>, config: SandboxConfig, archiveUrl: (sha: string) => string) {
  const baseUrl = base && config.mutationCommand ? archiveUrl(base) : undefined;
  const container = {
    name: 'fetch',
    image: config.fetchImage,
    env: [{ name: 'ARCHIVE_URL', value: archiveUrl(sha) }, ...(baseUrl ? [{ name: 'BASE_URL', value: baseUrl }] : [])],
    command: ['sh', '-c', `set -eo pipefail; wget -q -O - "$ARCHIVE_URL" | tar xz -C ${WORK_DIR} --strip-components=1; if [ -n "$BASE_URL" ]; then mkdir ${WORK_DIR}/${BASE_DIR}; wget -q -O - "$BASE_URL" | tar xz -C ${WORK_DIR}/${BASE_DIR} --strip-components=1; fi`],
    volumeMounts: [{ name: 'work', mountPath: WORK_DIR }],
  };
  return job(id, 'fetch', FETCH_DEADLINE_SECONDS, container, config);
}

export const BUILD_STATUS_FILE = '/tmp/build.status';

export function buildContainerCommand(build: string, logFile = BUILD_LOG_FILE, terminationLog = '/dev/termination-log', statusFile = BUILD_STATUS_FILE): string {
  const keepLog = `tail -c ${BUILD_LOG_TAIL_BYTES} ${logFile} > ${terminationLog}`;
  return `{ (${build}) 2>&1; echo $? > ${statusFile}; } | tee ${logFile}; ${keepLog}; if [ -s ${statusFile} ]; then exit $(cat ${statusFile}); else exit 1; fi`;
}

export function buildJob(id: string, config: SandboxConfig) {
  const build = buildScript(config);
  const container = {
    name: 'build',
    image: config.buildImage,
    workingDir: WORK_DIR,
    env: extraEnv(config, CACHE_DIR),
    command: ['sh', '-c', buildContainerCommand(build)],
    volumeMounts: [{ name: 'work', mountPath: WORK_DIR }, { name: 'cache', mountPath: CACHE_DIR }],
  };
  const cache = { name: 'cache', persistentVolumeClaim: { claimName: BUILD_CACHE_CLAIM } };
  return job(id, 'build', (config.buildDeadlineSeconds ?? BUILD_DEADLINE_SECONDS) + BUILD_BACKSTOP_SECONDS, container, config, { dnsConfig: NDOTS_DNS_CONFIG }, [cache]);
}

// With `render`, the renderer runs as a second container of the pod: it loads the app at the pod's loopback, and the pod is ready only when both listen.
// With `onBuild`, the pod runs another sandbox's build: it mounts that sandbox's claim, on that claim's node since the claim is ReadWriteOnce.
export function runPod(id: string, config: SandboxConfig, render = false, onBuild?: { claim: string; node: string }) {
  const container = {
    name: 'app',
    image: config.runImage ?? config.buildImage,
    workingDir: WORK_DIR,
    command: ['sh', '-c', runScript(config)],
    env: [...extraEnv(config), { name: 'PORT', value: String(APP_PORT) }],
    ports: [{ containerPort: APP_PORT }],
    readinessProbe: { tcpSocket: { port: APP_PORT } },
    terminationMessagePolicy: 'FallbackToLogsOnError',
    volumeMounts: [
      { name: 'work', mountPath: WORK_DIR, readOnly: true },
      { name: 'tmp', mountPath: '/tmp' },
    ],
  };
  const volumes = [workVolume(onBuild?.claim ?? id, true), { name: 'tmp', emptyDir: {} }, ...(render ? [{ name: 'render-tmp', emptyDir: {} }, { name: 'render-shm', emptyDir: { medium: 'Memory' } }] : [])];
  const spec = sandboxPodSpec(container, volumes, config, render ? [renderContainer(config)] : []);
  return {
    apiVersion: 'v1',
    kind: 'Pod',
    metadata: { name: `${id}-run`, labels: { ...labels(id, 'run'), ...(render && { [RENDER_LABEL]: 'true' }) } },
    spec: onBuild ? { ...spec, affinity: onNode(onBuild.node) } : spec,
  };
}

function onNode(node: string) {
  const term = { matchFields: [{ key: 'metadata.name', operator: 'In', values: [node] }] };
  return { nodeAffinity: { requiredDuringSchedulingIgnoredDuringExecution: { nodeSelectorTerms: [term] } } };
}

function renderContainer(config: SandboxConfig) {
  const image = config.browserImage ?? DEFAULT_BROWSER_IMAGE;
  const env = { ...renderEnv(APP_PORT, RENDER_PORT), npm_config_registry: config.npmRegistry, HOME: '/tmp' };
  return {
    name: 'render',
    image,
    command: ['sh', '-c', browserCommand(image)],
    // The renderer's own values replace the sandbox's of the same name: its /tmp cache, not the build cache that is not mounted here.
    env: [...extraEnv(config).filter(({ name }) => !(name in env)), ...Object.entries(env).map(([name, value]) => ({ name, value }))],
    ports: [{ containerPort: RENDER_PORT }],
    readinessProbe: { tcpSocket: { port: RENDER_PORT } },
    volumeMounts: [{ name: 'render-tmp', mountPath: '/tmp' }, { name: 'render-shm', mountPath: '/dev/shm' }],
  };
}

// The headless browser of one inspection: it opens the app through its service and writes the answer to its log.
export function inspectionJob(id: string, name: string, env: Record<string, string>, image: string, command: string, deadlineSeconds: number, config: SandboxConfig) {
  const merged = { npm_config_registry: config.npmRegistry, HOME: '/tmp', ...env };
  const container = {
    name: 'browser',
    image,
    command: ['sh', '-c', command],
    // The inspection's values replace the sandbox's of the same name.
    env: [...extraEnv(config).filter(({ name }) => !(name in merged)), ...Object.entries(merged).map(([name, value]) => ({ name, value }))],
  };
  return {
    apiVersion: 'batch/v1',
    kind: 'Job',
    metadata: { name, labels: labels(id) },
    spec: {
      backoffLimit: 0,
      activeDeadlineSeconds: deadlineSeconds,
      template: { metadata: { labels: labels(id, 'inspect') }, spec: { ...sandboxPodSpec(container, [], config), dnsConfig: NDOTS_DNS_CONFIG } },
    },
  };
}

// The browser's pods may reach the app; the observer's policy admits only the observer.
export function inspectionPolicy(id: string) {
  return {
    apiVersion: 'networking.k8s.io/v1',
    kind: 'NetworkPolicy',
    metadata: { name: `${id}-inspect`, labels: labels(id) },
    spec: {
      podSelector: { matchLabels: labels(id, 'run') },
      policyTypes: ['Ingress'],
      ingress: [{ from: [{ podSelector: { matchLabels: labels(id, 'inspect') } }], ports: [{ port: APP_PORT }] }],
    },
  };
}

// The browser pod of one inspection may reach the sandbox's app pod on the app port and the npm registry, plus cluster DNS, and nothing else.
// The app is chosen by label: Cilium does not match an ipBlock against pod addresses inside the cluster, so an address rule would block the browser.
// DNS is allowed because the registry is named by its service host.
export function inspectionEgress(id: string, name: string, registryUrl: string, observerNamespace: string) {
  const registry = new URL(registryUrl);
  const registryPort = Number(registry.port) || (registry.protocol === 'https:' ? 443 : 80);
  return {
    apiVersion: 'networking.k8s.io/v1',
    kind: 'NetworkPolicy',
    metadata: { name, labels: labels(id) },
    spec: {
      podSelector: { matchLabels: { 'job-name': name } },
      policyTypes: ['Egress'],
      egress: [
        { to: [{ podSelector: { matchLabels: labels(id, 'run') } }], ports: [{ port: APP_PORT, protocol: 'TCP' }] },
        { to: [npmCachePeer(observerNamespace)], ports: [{ port: registryPort, protocol: 'TCP' }] },
        { to: [KUBE_DNS_PEER], ports: [{ port: DNS_PORT, protocol: 'UDP' }, { port: DNS_PORT, protocol: 'TCP' }] },
      ],
    },
  };
}

// A repository's factory/build and factory/run replace the factory's commands. The mutation command, when the factory sets one, runs after either build on the files that differ from the base commit, so the repository cannot skip it; its exit status is the build's.
export function buildScript({ buildCommand, mutationCommand }: Pick<SandboxConfig, 'buildCommand' | 'mutationCommand'>): string {
  // Spliced in bare, a multi-line command breaks `; fi`, and on the left of `&&` its `set -e` is ignored, so a failing line would not fail the build.
  const build = `if [ -f ${REPO_BUILD_SCRIPT} ]; then sh ${REPO_BUILD_SCRIPT}; else sh -c ${shellQuote(buildCommand)}; fi`;
  if (!mutationCommand) return build;
  return `${FIND_CHANGED}; ${build} && if [ -s ${CHANGED_FILES} ]; then CHANGED_FILES=${CHANGED_FILES} sh -c ${shellQuote(mutationCommand)}; fi`;
}

const shellQuote = (text: string): string => `'${text.replaceAll("'", "'\\''")}'`;

export function runScript({ runCommand }: Pick<SandboxConfig, 'runCommand'>): string {
  return `if [ -f ${REPO_RUN_SCRIPT} ]; then exec sh ${REPO_RUN_SCRIPT}; else exec sh -c ${shellQuote(runCommand)}; fi`;
}

// Pod limits in Docker's terms: 500m CPUs is 0.5, and Docker reads g, m and k as Gi, Mi and Ki.
export function dockerLimits({ limits }: { limits?: { cpu?: string; memory?: string } }): string[] {
  const cpu = limits?.cpu ?? DEFAULT_RESOURCES.limits.cpu;
  const cpus = cpu.endsWith('m') ? String(Number(cpu.slice(0, -1)) / MILLICPUS_PER_CPU) : cpu;
  const memory = (limits?.memory ?? DEFAULT_RESOURCES.limits.memory).replace(/([KMG])i$/, (_, unit: string) => unit.toLowerCase());
  return ['--cpus', cpus, '--memory', memory];
}

export function appService(id: string, render = false) {
  // A Service with several ports needs them named.
  const ports: { name?: string; port: number }[] = render ? [{ name: 'app', port: APP_PORT }, { name: 'render', port: RENDER_PORT }] : [{ port: APP_PORT }];
  return {
    apiVersion: 'v1',
    kind: 'Service',
    metadata: { name: id, labels: labels(id) },
    // A renderer that is not ready must not hide the app from its service.
    spec: { selector: labels(id, 'run'), ports, ...(render && { publishNotReadyAddresses: true }) },
  };
}

// Some CNIs (Cilium) leave statefulset.kubernetes.io/pod-name out of identities, so ingress is granted to the observer's role;
// that equals the observer only while its role runs one replica, which start() enforces through OBSERVERS.
export function observerPolicy(id: string, observer: string, observerNamespace: string, render = false) {
  const from = {
    namespaceSelector: { matchLabels: { 'kubernetes.io/metadata.name': observerNamespace } },
    podSelector: { matchLabels: { app: roleOf(observer) } },
  };
  return {
    apiVersion: 'networking.k8s.io/v1',
    kind: 'NetworkPolicy',
    metadata: { name: `${id}-observer`, labels: labels(id) },
    spec: {
      podSelector: { matchLabels: labels(id, 'run') },
      policyTypes: ['Ingress'],
      ingress: [{ from: [from], ports: [{ port: APP_PORT }, ...(render ? [{ port: RENDER_PORT }] : [])] }],
    },
  };
}

function job(id: string, phase: string, deadlineSeconds: number, container: object, config: SandboxConfig, podOptions: object = {}, extraVolumes: object[] = []) {
  return {
    apiVersion: 'batch/v1',
    kind: 'Job',
    metadata: { name: `${id}-${phase}`, labels: labels(id) },
    spec: {
      backoffLimit: 0,
      activeDeadlineSeconds: deadlineSeconds,
      template: {
        metadata: { labels: labels(id, phase) },
        spec: { ...sandboxPodSpec(container, [workVolume(id, false), ...extraVolumes], config), ...podOptions },
      },
    },
  };
}

function sandboxPodSpec(container: object, volumes: object[], { runtimeClass, resources }: SandboxConfig, sidecars: object[] = []) {
  return {
    ...(runtimeClass && { runtimeClassName: runtimeClass }),
    automountServiceAccountToken: false,
    enableServiceLinks: false,
    securityContext: { runAsUser: SANDBOX_UID, runAsGroup: SANDBOX_UID },
    restartPolicy: 'Never',
    volumes,
    containers: [container, ...sidecars].map((each) => ({ ...each, resources: resources ?? DEFAULT_RESOURCES })),
  };
}

// Listed before the factory's own variables, which come last and so win a name clash.
// Only build pods mount the cache, so only they get `${BUILD_CACHE}`.
function extraEnv({ env = {}, npmRegistry }: SandboxConfig, buildCache?: string) {
  return Object.entries(expandEnv(env, { NPM_REGISTRY: npmRegistry, BUILD_CACHE: buildCache })).map(([name, value]) => ({ name, value }));
}

const FACTORY_VALUE = /\$\{(NPM_REGISTRY|BUILD_CACHE)\}/g;
type FactoryValues = { NPM_REGISTRY?: string; BUILD_CACHE?: string };

// sandbox.env values may name `${NPM_REGISTRY}` (the factory's npm cache) and `${BUILD_CACHE}` (a directory kept across builds);
// an entry naming one this deployment target lacks is left out.
export function expandEnv(env: Record<string, string>, values: FactoryValues): Record<string, string> {
  const expanded: Record<string, string> = {};
  for (const [name, value] of Object.entries(env)) {
    const named = [...value.matchAll(FACTORY_VALUE)].map((match) => match[1] as keyof FactoryValues);
    if (named.some((key) => values[key] === undefined)) continue;
    expanded[name] = value.replace(FACTORY_VALUE, (_, key: keyof FactoryValues) => values[key] ?? '');
  }
  return expanded;
}

function workVolume(id: string, readOnly: boolean) {
  return { name: 'work', persistentVolumeClaim: { claimName: id, readOnly } };
}

function labels(id: string, phase?: string): Record<string, string> {
  return phase ? { [SANDBOX_LABEL]: id, phase } : { [SANDBOX_LABEL]: id };
}
