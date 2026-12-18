import https from 'node:https';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import {
  SANDBOX_LABEL, address, sandboxId, nextAction, sandboxStatus, observe, failureLog, deadlineExceeded, deadlineStop, enforceBuildDeadline, BUILD_DEADLINE_SECONDS,
  workClaim, fetchJob, buildJob, runPod, appService, observerPolicy, roleOf, startError, kubePaths, renderAddress, rendererState,
  appError, appIdOf, podState, HTTP_NOT_SERVING, notServingMessage, OWNER_LABEL,
  ARCHIVE_PORT, AGENT_PORT, BUILD_LOG_TAIL_BYTES, DEFAULT_TTL_SECONDS, MS_PER_SECOND, RENDERER_GRACE_MS,
} from './sandbox.ts';
import { DEFAULT_BROWSER_IMAGE, readCapped } from './inspection.ts';
import { inspectSandbox } from './browser-job.ts';
import type { BrowserKube } from './browser-job.ts';
import type { Action, KubeObject, Sandbox } from './sandbox.ts';
import http from 'node:http';
import {
  BadRequest, HTTP_ACCEPTED, HTTP_BAD_GATEWAY, HTTP_BAD_REQUEST, HTTP_CONFLICT, HTTP_CREATED, HTTP_FORBIDDEN, HTTP_INTERNAL_ERROR, HTTP_METHOD_NOT_ALLOWED, HTTP_NOT_FOUND, HTTP_OK, callerName, createServer, listen, logger, readJson, reply, required, tlsOptions,
} from '../agent/service.ts';

const CONTROL_PORT = AGENT_PORT;
const RECONCILE_INTERVAL_MS = 1_000;
const TOKEN_BYTES = 32;
// Not a status: the first one that is an error for a Kubernetes answer.
const HTTP_REDIRECT_START = 300;
const ERROR_CHARS = 1_000;
const SERVICE_ACCOUNT_DIR = '/var/run/secrets/kubernetes.io/serviceaccount';

type Kind = 'claim' | 'job' | 'pod' | 'service' | 'policy';
type HttpError = Error & { status: number };
interface KubeList { items: KubeObject[] }
interface StartRequest { sha?: string; observer?: string; tag?: string; base?: string; render?: boolean }

const config = {
  orchestrator: required('ORCHESTRATOR'),
  observers: new Set(required('OBSERVERS').split(',')),
  observerNamespace: required('AGENTS_NAMESPACE'),
  namespace: required('SANDBOX_NAMESPACE'),
  runtimeClass: process.env.RUNTIME_CLASS || undefined,
  gitUrl: required('GIT_URL'),
  repo: required('CODE_REPO'),
  podIp: required('POD_IP'),
  ttlSeconds: Number(process.env.TTL_SECONDS ?? DEFAULT_TTL_SECONDS),
  fetchImage: required('FETCH_IMAGE'),
  buildImage: required('BUILD_IMAGE'),
  buildCommand: required('BUILD_COMMAND'),
  mutationCommand: process.env.MUTATION_COMMAND || undefined,
  runCommand: required('RUN_COMMAND'),
  browserImage: process.env.BROWSER_IMAGE || DEFAULT_BROWSER_IMAGE,
  npmRegistry: required('NPM_REGISTRY'),
  runImage: process.env.RUN_IMAGE || undefined,
  env: JSON.parse(process.env.SANDBOX_ENV ?? '{}') as Record<string, string>,
  resources: process.env.SANDBOX_RESOURCES ? JSON.parse(process.env.SANDBOX_RESOURCES) as object : undefined,
  buildDeadlineSeconds: process.env.BUILD_DEADLINE_SECONDS ? Number(process.env.BUILD_DEADLINE_SECONDS) : undefined,
};
// shortcut: tokens live in memory, so a launcher restart fails in-flight fetches; persist them if restarts become common.
const archiveTokens = new Map<string, { id: string; sha: string }>();

const KINDS: Record<Kind, string> = kubePaths(config.namespace);

const log = logger('launcher');
let reconciling = false;
type Kube = <T = unknown>(method: string, path: string, body?: object) => Promise<T>;
type KubeText = (path: string) => Promise<string>;
// Every Kubernetes call goes through these; tests replace them and reset them afterwards.
let kubeCall: Kube = realKube;
let kubeTextCall: KubeText = realKubeText;
export const testing = {
  handleControl, handleArchive, collectJson, archiveTokens, reconcile, start, destroy,
  setKube: (fake: Kube, fakeText: KubeText) => {
    kubeCall = fake;
    kubeTextCall = fakeText;
  },
  resetKube: () => {
    kubeCall = realKube;
    kubeTextCall = realKubeText;
  },
};
if (import.meta.main) main();

function main(): void {
  listen(createServer(handleControl), CONTROL_PORT, () => undefined);
  http.createServer(handleArchive).listen(ARCHIVE_PORT);
  setInterval(reconcileOnce, RECONCILE_INTERVAL_MS);
  log('started', { controlPort: CONTROL_PORT, archivePort: ARCHIVE_PORT, orchestrator: config.orchestrator });
}

async function handleControl(request: IncomingMessage, response: ServerResponse): Promise<void> {
  const caller = callerName(request);
  if (caller !== config.orchestrator) return reply(response, HTTP_FORBIDDEN, { error: `caller ${caller} is not the orchestrator` });
  try {
    const [, collection, id, action] = new URL(request.url ?? '/', 'https://launcher').pathname.split('/');
    if (collection !== 'sandboxes') return reply(response, HTTP_NOT_FOUND, { error: 'unknown path' });
    if (request.method === 'POST' && id && action === 'inspections') return reply(response, HTTP_OK, await inspect(id, await readJson<{ paths?: unknown }>(request)));
    if (request.method === 'POST' && id && action === 'apps') return reply(response, HTTP_OK, await startApp(id, await readJson<{ name?: unknown }>(request)));
    if (request.method === 'POST' && !id) return reply(response, HTTP_CREATED, await start(await readJson<StartRequest>(request)));
    if (request.method === 'GET' && id) return reply(response, HTTP_OK, await describe(id));
    if (request.method === 'DELETE' && id) return reply(response, HTTP_ACCEPTED, await destroy(id));
    reply(response, HTTP_METHOD_NOT_ALLOWED, { error: 'method not allowed' });
  } catch (error) {
    // The shared server answers a malformed body with 400.
    if (error instanceof BadRequest) throw error;
    const failure = error as Partial<HttpError>;
    reply(response, failure.status ?? HTTP_INTERNAL_ERROR, { error: failure.message });
  }
}

async function start(request: StartRequest) {
  const refused = startError(request, config.observers);
  if (refused) throw httpError(HTTP_BAD_REQUEST, refused);
  if (request.render !== undefined && typeof request.render !== 'boolean') throw httpError(HTTP_BAD_REQUEST, 'render must be a boolean');
  const { sha, observer, tag, base } = request as { sha: string; observer: string; tag?: string; base?: string };
  const render = request.render === true;
  await requireSingleReplica(roleOf(observer));
  const id = sandboxId(sha, observer, tag);
  const expiresAt = Date.now() + config.ttlSeconds * MS_PER_SECOND;
  await createOrKeep('claim', workClaim(id, sha, observer, expiresAt, base, render));
  log('sandbox requested', { id, sha, observer });
  return describe(id, render);
}

// shortcut: checked at start only; scaling an observer role up later admits its new replicas until the sandbox's TTL. Recheck in reconcile if roles get scaled mid-wave.
async function requireSingleReplica(role: string): Promise<void> {
  const path = `/apis/apps/v1/namespaces/${config.observerNamespace}/statefulsets/${role}`;
  const statefulSet = await kube<{ spec: { replicas: number } }>('GET', path);
  if (statefulSet.spec.replicas !== 1) {
    throw httpError(HTTP_CONFLICT, `role ${role} runs ${statefulSet.spec.replicas} replicas; network policy can only single out one`);
  }
}

// `render` is what the request just asked for; later calls read it from the claim.
async function describe(id: string, render = false) {
  const claim = await kube<KubeObject>('GET', `${KINDS.claim}/${id}`);
  const { body, rendererFailed } = await describeClaim(id, claim);
  return !rendererFailed && (render || observe(claim, new Map(), new Map()).render) ? { ...body, renderAddress: renderAddress(id, config.namespace) } : body;
}

// When the app answered, per sandbox: the renderer's grace runs from there. Sandboxes whose renderer failure was logged are kept so it is logged once.
const appReadyAt = new Map<string, number>();
const rendererLogged = new Set<string>();
const rendererGraceMs = Number(process.env.RENDERER_GRACE_MS ?? RENDERER_GRACE_MS);

// A sandbox with a renderer is ready once the app answered and the renderer either answered or was given up; a failed renderer only costs the renderAddress.
async function settleRenderer(sandbox: Sandbox, pods: KubeObject[]): Promise<boolean> {
  const id = sandbox.id;
  const pod = pods.find((item) => item.metadata.name === `${id}-run`);
  if (sandbox.run === 'ready' && !appReadyAt.has(id)) appReadyAt.set(id, Date.now());
  const state = rendererState(pod, appReadyAt.get(id), Date.now(), rendererGraceMs);
  if (state === 'waiting' && sandbox.run === 'ready') sandbox.run = 'starting';
  if (state !== 'failed') return false;
  if (!rendererLogged.has(id)) {
    rendererLogged.add(id);
    const text = await kubeText(`${KINDS.pod}/${id}-run/log?container=render&tailLines=100`).catch((error: Error) => `(no renderer log: ${error.message})`);
    log('renderer failed', { id, log: Buffer.from(text).subarray(-BUILD_LOG_TAIL_BYTES).toString('utf8') });
  }
  return true;
}

async function describeClaim(id: string, claim: KubeObject): Promise<{ body: object; rendererFailed: boolean }> {
  const keptReport = keptDeadlines.get(id);
  if (keptReport) {
    // The build was stopped at its deadline: no Job or pod listing is needed.
    const stopped = observe(claim, new Map(), new Map());
    stopped.fetch = 'succeeded';
    stopped.build = 'failed';
    const phases = { fetch: stopped.fetch, build: stopped.build, run: stopped.run };
    return { body: { id, sha: stopped.sha, observer: stopped.observer, status: sandboxStatus(stopped), phases, failureLog: await keptReport, address: address(id, config.namespace), expiresAt: stopped.expiresAt }, rendererFailed: false };
  }
  const selector = `?labelSelector=${encodeURIComponent(`${SANDBOX_LABEL}=${id}`)}`;
  const [jobs, pods] = await Promise.all([kube<KubeList>('GET', KINDS.job + selector), kube<KubeList>('GET', KINDS.pod + selector)]);
  const sandbox = observe(claim, byName(jobs.items), byName(pods.items));
  const kept = await stopLateBuild(sandbox, jobs.items, pods.items);
  const rendererFailed = sandbox.render === true && (await settleRenderer(sandbox, pods.items));
  const phases = { fetch: sandbox.fetch, build: sandbox.build, run: sandbox.run };
  const status = sandboxStatus(sandbox);
  const body = { id, sha: sandbox.sha, observer: sandbox.observer, status, phases, failureLog: kept ?? failureLog(pods.items, phases, await buildDeadlineStop(jobs.items, pods.items, phases.build)), address: address(id, config.namespace), expiresAt: sandbox.expiresAt };
  return { body, rendererFailed };
}

// Reports of builds the launcher stopped at their deadline; kept in memory only, by sandbox id.
const keptDeadlines = new Map<string, Promise<string>>();
const deadlineDeps = {
  now: Date.now,
  seconds: config.buildDeadlineSeconds ?? BUILD_DEADLINE_SECONDS,
  readLog: (podName: string) => kubeText(`${KINDS.pod}/${podName}/log?container=build&timestamps=true&tailLines=1000`),
  deleteJob: async (jobName: string) => void await kube('DELETE', `${KINDS.job}/${jobName}?propagationPolicy=Background`).catch(ignoreMissing),
};

// Stops the sandbox's build when it ran past its deadline, marking it failed; returns the kept report.
async function stopLateBuild(sandbox: Sandbox, jobs: KubeObject[], pods: KubeObject[]): Promise<string | undefined> {
  const job = jobs.find((item) => item.metadata.name === `${sandbox.id}-build`);
  const own = pods.filter((pod) => pod.metadata.labels?.[SANDBOX_LABEL] === sandbox.id);
  const report = enforceBuildDeadline(keptDeadlines, sandbox.id, job, own, deadlineDeps);
  if (!report) return undefined;
  sandbox.build = 'failed';
  return report;
}

// The killed build script wrote no termination message, so a deadline stop is reported from the pod log.
async function buildDeadlineStop(jobs: KubeObject[], pods: KubeObject[], build: string | undefined) {
  const job = jobs.find((item) => item.metadata.name.endsWith('-build'));
  if (build !== 'failed' || !job || !deadlineExceeded(job)) return undefined;
  const pod = pods.find((candidate) => candidate.metadata.labels?.phase === 'build');
  const path = pod && `${KINDS.pod}/${pod.metadata.name}/log?container=build&timestamps=true&tailLines=1000`;
  const podLog = path ? await kubeText(path).catch(() => '') : '';
  return deadlineStop(job, podLog, config.buildDeadlineSeconds ?? BUILD_DEADLINE_SECONDS);
}

const browserKube: BrowserKube = {
  kube,
  logs: kubeText,
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  now: Date.now,
  log,
};

function inspect(id: string, body: { paths?: unknown }) {
  return inspectSandbox(id, body, browserKube, config);
}

// A second app on a ready sandbox's build; asking again answers its state.
async function startApp(id: string, { name }: { name?: unknown }) {
  if (typeof name !== 'string') throw httpError(HTTP_BAD_REQUEST, 'name must be a string');
  const refused = appError(id, name);
  if (refused) throw httpError(HTTP_BAD_REQUEST, refused);
  const appId = appIdOf(id, name);
  const sandbox = observe(await kube<KubeObject>('GET', `${KINDS.claim}/${id}`), new Map(), new Map());
  const pod = await podNamed(`${appId}-run`);
  if (!pod) await createApp(appId, sandbox);
  return describeApp(appId, sandbox, pod);
}

// Its objects carry the sandbox as owner, so removing the sandbox removes them.
async function createApp(appId: string, sandbox: Sandbox): Promise<void> {
  const base = await podNamed(`${sandbox.id}-run`);
  const node = podState(base) === 'ready' ? base?.spec?.nodeName : undefined;
  if (!node) throw httpError(HTTP_NOT_SERVING, notServingMessage(sandbox.id));
  const render = sandbox.render === true;
  const owned = <T extends { metadata: { labels: Record<string, string> } }>(object: T) => ({ ...object, metadata: { ...object.metadata, labels: { ...object.metadata.labels, [OWNER_LABEL]: sandbox.id } } });
  await createOrKeep('service', owned(appService(appId, render)));
  await createOrKeep('policy', owned(observerPolicy(appId, sandbox.observer, config.observerNamespace, render)));
  await createOrKeep('pod', owned(runPod(appId, config, render, { claim: sandbox.id, node })));
}

async function describeApp(appId: string, sandbox: Sandbox, pod: KubeObject | undefined) {
  const app: Sandbox = { ...sandbox, id: appId, fetch: 'succeeded', build: 'succeeded', run: podState(pod) ?? 'starting' };
  const pods = pod ? [pod] : [];
  const rendererFailed = app.render === true && (await settleRenderer(app, pods));
  const phases = { run: app.run };
  const body = { id: appId, sha: app.sha, observer: app.observer, status: sandboxStatus(app), phases, failureLog: failureLog(pods, phases), address: address(appId, config.namespace), expiresAt: app.expiresAt };
  return app.render && !rendererFailed ? { ...body, renderAddress: renderAddress(appId, config.namespace) } : body;
}

type ScheduledPod = KubeObject & { spec?: { nodeName?: string } };

function podNamed(name: string): Promise<ScheduledPod | undefined> {
  return kube<ScheduledPod>('GET', `${KINDS.pod}/${name}`).catch((error: HttpError) => {
    ignoreMissing(error);
    return undefined;
  });
}

async function destroy(id: string) {
  await removeSandbox(id);
  return { id, status: 'destroying' };
}

// A pass slower than the interval is not overlapped: two passes would act on the same sandbox twice.
async function reconcileOnce(): Promise<void> {
  if (reconciling) return;
  reconciling = true;
  try {
    await reconcile();
  } catch (error) {
    log('reconcile failed', { error: String(error) });
  } finally {
    reconciling = false;
  }
}

async function reconcile(): Promise<void> {
  const selector = `?labelSelector=${encodeURIComponent(SANDBOX_LABEL)}`;
  const [claims, jobs, pods] = await Promise.all((['claim', 'job', 'pod'] as const).map((kind) => kube<KubeList>('GET', KINDS[kind] + selector)));
  const jobsByName = byName(jobs.items);
  const podsByName = byName(pods.items);
  for (const claim of claims.items) {
    const sandbox = observe(claim, jobsByName, podsByName);
    await stopLateBuild(sandbox, jobs.items, pods.items);
    // One sandbox the cluster refuses must not stop the others from advancing.
    await advance(sandbox, nextAction(sandbox, Date.now())).catch((error: Error) => log('sandbox step failed', { id: sandbox.id, error: error.message }));
  }
}

async function advance(sandbox: Sandbox, action: Action): Promise<void> {
  const { id } = sandbox;
  if (action) log('sandbox step', { id, action });
  if (action === 'destroy') return removeSandbox(id);
  if (action === 'fetch') return createOrKeep('job', fetchJob(sandbox, config, (sha) => issueArchiveUrl({ id, sha })));
  if (action === 'build') return createOrKeep('job', buildJob(id, config));
  if (action !== 'run') return;
  const render = sandbox.render === true;
  await createOrKeep('service', appService(id, render));
  await createOrKeep('policy', observerPolicy(id, sandbox.observer, config.observerNamespace, render));
  await createOrKeep('pod', runPod(id, config, render));
}

async function removeSandbox(id: string): Promise<void> {
  // The sandbox's second apps run on its claim, so they go first.
  await removeLabelled(`${OWNER_LABEL}=${id}`, ['pod', 'service', 'policy']);
  await removeLabelled(`${SANDBOX_LABEL}=${id}`, ['job', 'pod', 'service', 'policy', 'claim']);
  keptDeadlines.delete(id);
  for (const kept of [appReadyAt, rendererLogged]) {
    for (const key of kept.keys()) if (key === id || key.startsWith(appIdOf(id, ''))) kept.delete(key);
  }
  for (const [token, entry] of archiveTokens) if (entry.id === id) archiveTokens.delete(token);
}

async function removeLabelled(label: string, kinds: Kind[]): Promise<void> {
  const selector = `?labelSelector=${encodeURIComponent(label)}`;
  for (const kind of kinds) {
    const { items } = await kube<KubeList>('GET', KINDS[kind] + selector);
    const deletions = items.map((item) => kube('DELETE', `${KINDS[kind]}/${item.metadata.name}?propagationPolicy=Background`).catch(ignoreMissing));
    await Promise.all(deletions);
  }
}

function issueArchiveUrl({ id, sha }: { id: string; sha: string }): string {
  const token = randomBytes(TOKEN_BYTES).toString('hex');
  archiveTokens.set(token, { id, sha });
  return `http://${config.podIp}:${ARCHIVE_PORT}/archive/${token}`;
}

function handleArchive(request: IncomingMessage, response: ServerResponse): void {
  const token = (request.url ?? '').split('/archive/')[1] ?? '';
  const entry = archiveTokens.get(token);
  if (!entry) return reply(response, HTTP_NOT_FOUND, { error: 'unknown or used token' });
  archiveTokens.delete(token);
  log('archive served', entry);
  const source = `${config.gitUrl}/api/v1/repos/${config.repo}/archive/${entry.sha}.tar.gz`;
  const upstream = https.get(source, tlsOptions(), (git) => {
    if (git.statusCode !== HTTP_OK) return reply(response, HTTP_BAD_GATEWAY, { error: `git host answered ${git.statusCode}` });
    response.writeHead(HTTP_OK, { 'Content-Type': 'application/gzip' });
    git.pipe(response);
  });
  upstream.on('error', (error) => {
    if (response.headersSent) return void response.destroy();
    reply(response, HTTP_BAD_GATEWAY, { error: error.message });
  });
}

async function createOrKeep(kind: Kind, body: object): Promise<void> {
  await kube('POST', KINDS[kind], body).catch((error: HttpError) => {
    if (error.status !== HTTP_CONFLICT) throw error;
  });
}

function kubeOptions(method: string, path: string) {
  return {
    method,
    host: process.env.KUBERNETES_SERVICE_HOST,
    port: process.env.KUBERNETES_SERVICE_PORT,
    path,
    ca: readFileSync(`${SERVICE_ACCOUNT_DIR}/ca.crt`),
    headers: { Authorization: `Bearer ${readFileSync(`${SERVICE_ACCOUNT_DIR}/token`, 'utf8')}`, 'Content-Type': 'application/json' },
  };
}

// A pod's log is plain text, not the JSON the other calls read; reading stops at the output cap.
function kubeText(path: string): Promise<string> {
  return kubeTextCall(path);
}

function realKubeText(path: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const request = https.request(kubeOptions('GET', path), (response) => {
      readCapped(response).then((text) => {
        if ((response.statusCode ?? HTTP_OK) < HTTP_REDIRECT_START) return resolve(text);
        reject(httpError(response.statusCode ?? HTTP_INTERNAL_ERROR, text.slice(0, ERROR_CHARS)));
      }, reject);
    });
    request.on('error', reject);
    request.end();
  });
}

function kube<T = unknown>(method: string, path: string, body?: object): Promise<T> {
  return kubeCall<T>(method, path, body);
}

function realKube<T = unknown>(method: string, path: string, body?: object): Promise<T> {
  const options = kubeOptions(method, path);
  return new Promise((resolve, reject) => {
    const request = https.request(options, (response) => collectJson(response, resolve, reject));
    request.on('error', reject);
    request.end(body ? JSON.stringify(body) : undefined);
  });
}

function collectJson<T>(response: IncomingMessage, resolve: (value: T) => void, reject: (error: Error) => void): void {
  const chunks: Buffer[] = [];
  response.on('data', (chunk: Buffer) => chunks.push(chunk));
  response.on('error', reject);
  response.on('end', () => {
    const status = response.statusCode ?? HTTP_OK;
    try {
      const parsed = JSON.parse(Buffer.concat(chunks).toString() || '{}');
      if (status < HTTP_REDIRECT_START) return resolve(parsed);
      reject(httpError(status, parsed?.message ?? `kubernetes answered ${status}`));
    } catch (error) {
      reject(error as Error);
    }
  });
}

function byName(items: KubeObject[]): Map<string, KubeObject> {
  return new Map(items.map((item) => [item.metadata.name, item]));
}

function ignoreMissing(error: HttpError): void {
  if (error.status !== HTTP_NOT_FOUND) throw error;
}

function httpError(status: number, message: string): HttpError {
  return Object.assign(new Error(message), { status });
}
