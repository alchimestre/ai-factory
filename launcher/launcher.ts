import https from 'node:https';
import http from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { TLSSocket } from 'node:tls';
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import {
  SANDBOX_LABEL, address, sandboxId, nextAction, sandboxStatus, observe, failureLog,
  workClaim, fetchJob, buildJob, runPod, appService, observerPolicy, roleOf, validateTag,
} from './sandbox.ts';
import { DEFAULT_BROWSER_IMAGE, readCapped } from './inspection.ts';
import { inspectSandbox } from './browser-job.ts';
import type { BrowserKube } from './browser-job.ts';
import type { Action, KubeObject, Sandbox } from './sandbox.ts';
import { HTTP_BAD_REQUEST, HTTP_FORBIDDEN, HTTP_NOT_FOUND, HTTP_OK, logger, readJson as readObject, required, tlsOptions } from '../agent/service.ts';

const CONTROL_PORT = 8443;
const ARCHIVE_PORT = 8080;
const RECONCILE_INTERVAL_MS = 1_000;
const TLS_RELOAD_INTERVAL_MS = 3_600_000;
const DEFAULT_TTL_SECONDS = 7_200;
const MS_PER_SECOND = 1_000;
const TOKEN_BYTES = 32;
const HTTP_CREATED = 201;
const HTTP_ACCEPTED = 202;
const HTTP_REDIRECT_START = 300;
const HTTP_METHOD_NOT_ALLOWED = 405;
const HTTP_CONFLICT = 409;
const HTTP_SERVER_ERROR = 500;
const HTTP_BAD_GATEWAY = 502;
const ERROR_CHARS = 1_000;
const SHA_PATTERN = /^[0-9a-f]{40}$/;
const SERVICE_ACCOUNT_DIR = '/var/run/secrets/kubernetes.io/serviceaccount';

type Kind = 'claim' | 'job' | 'pod' | 'service' | 'policy';
type HttpError = Error & { status: number };
interface KubeList { items: KubeObject[] }
interface StartRequest { sha?: string; observer?: string; tag?: string }

const config = {
  orchestrator: required('ORCHESTRATOR'),
  observers: new Set(required('OBSERVERS').split(',')),
  observerNamespace: required('AGENTS_NAMESPACE'),
  namespace: required('SANDBOX_NAMESPACE'),
  runtimeClass: process.env.RUNTIME_CLASS || undefined,
  forgejoUrl: required('FORGEJO_URL'),
  repo: required('CODE_REPO'),
  podIp: required('POD_IP'),
  ttlSeconds: Number(process.env.TTL_SECONDS ?? DEFAULT_TTL_SECONDS),
  fetchImage: required('FETCH_IMAGE'),
  buildImage: required('BUILD_IMAGE'),
  buildCommand: required('BUILD_COMMAND'),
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

const KINDS: Record<Kind, string> = {
  claim: `/api/v1/namespaces/${config.namespace}/persistentvolumeclaims`,
  job: `/apis/batch/v1/namespaces/${config.namespace}/jobs`,
  pod: `/api/v1/namespaces/${config.namespace}/pods`,
  service: `/api/v1/namespaces/${config.namespace}/services`,
  policy: `/apis/networking.k8s.io/v1/namespaces/${config.namespace}/networkpolicies`,
};

const log = logger('launcher');
let reconciling = false;
main();

function main(): void {
  const control = https.createServer({ ...tlsOptions(), requestCert: true, rejectUnauthorized: true }, handleControl);
  control.listen(CONTROL_PORT);
  setInterval(() => control.setSecureContext(tlsOptions()), TLS_RELOAD_INTERVAL_MS);
  http.createServer(handleArchive).listen(ARCHIVE_PORT);
  setInterval(reconcileOnce, RECONCILE_INTERVAL_MS);
  log('started', { controlPort: CONTROL_PORT, archivePort: ARCHIVE_PORT, orchestrator: config.orchestrator });
}

async function handleControl(request: IncomingMessage, response: ServerResponse): Promise<void> {
  const caller = (request.socket as TLSSocket).getPeerCertificate().subject?.CN;
  if (caller !== config.orchestrator) return reply(response, HTTP_FORBIDDEN, { error: `caller ${caller} is not the orchestrator` });
  try {
    const [, collection, id, action] = new URL(request.url ?? '/', 'https://launcher').pathname.split('/');
    if (collection !== 'sandboxes') return reply(response, HTTP_NOT_FOUND, { error: 'unknown path' });
    if (request.method === 'POST' && id && action === 'inspections') return reply(response, HTTP_OK, await inspect(id, await readInspectionBody(request)));
    if (request.method === 'POST' && !id) return reply(response, HTTP_CREATED, await start(await readJson(request)));
    if (request.method === 'GET' && id) return reply(response, HTTP_OK, await describe(id));
    if (request.method === 'DELETE' && id) return reply(response, HTTP_ACCEPTED, await destroy(id));
    reply(response, HTTP_METHOD_NOT_ALLOWED, { error: 'method not allowed' });
  } catch (error) {
    const failure = error as Partial<HttpError>;
    reply(response, failure.status ?? HTTP_SERVER_ERROR, { error: failure.message });
  }
}

async function start({ sha, observer, tag }: StartRequest) {
  if (!sha || !SHA_PATTERN.test(sha)) throw httpError(HTTP_BAD_REQUEST, 'sha must be a full 40-character commit id');
  if (!observer || !config.observers.has(observer)) throw httpError(HTTP_BAD_REQUEST, `observer ${observer} is not allowed`);
  if (tag !== undefined) {
    try {
      validateTag(tag);
    } catch (error) {
      throw httpError(HTTP_BAD_REQUEST, (error as Error).message);
    }
  }
  await requireSingleReplica(roleOf(observer));
  const id = sandboxId(sha, observer, tag);
  const expiresAt = Date.now() + config.ttlSeconds * MS_PER_SECOND;
  await createOrKeep('claim', workClaim(id, sha, observer, expiresAt));
  log('sandbox requested', { id, sha, observer });
  return describe(id);
}

// shortcut: checked at start only; scaling an observer role up later admits its new replicas until the sandbox's TTL. Recheck in reconcile if roles get scaled mid-wave.
async function requireSingleReplica(role: string): Promise<void> {
  const path = `/apis/apps/v1/namespaces/${config.observerNamespace}/statefulsets/${role}`;
  const statefulSet = await kube<{ spec: { replicas: number } }>('GET', path);
  if (statefulSet.spec.replicas !== 1) {
    throw httpError(HTTP_CONFLICT, `role ${role} runs ${statefulSet.spec.replicas} replicas; network policy can only single out one`);
  }
}

async function describe(id: string) {
  const claim = await kube<KubeObject>('GET', `${KINDS.claim}/${id}`);
  const selector = `?labelSelector=${encodeURIComponent(`${SANDBOX_LABEL}=${id}`)}`;
  const [jobs, pods] = await Promise.all([kube<KubeList>('GET', KINDS.job + selector), kube<KubeList>('GET', KINDS.pod + selector)]);
  const sandbox = observe(claim, byName(jobs.items), byName(pods.items));
  const phases = { fetch: sandbox.fetch, build: sandbox.build, run: sandbox.run };
  const status = sandboxStatus(sandbox);
  return { id, sha: sandbox.sha, observer: sandbox.observer, status, phases, failureLog: failureLog(pods.items, phases), address: address(id, config.namespace), expiresAt: sandbox.expiresAt };
}

async function readInspectionBody(request: IncomingMessage): Promise<{ paths?: unknown }> {
  try {
    return await readObject<{ paths?: unknown }>(request);
  } catch (error) {
    throw httpError(HTTP_BAD_REQUEST, (error as Error).message);
  }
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
    // One sandbox the cluster refuses must not stop the others from advancing.
    await advance(sandbox, nextAction(sandbox, Date.now())).catch((error: Error) => log('sandbox step failed', { id: sandbox.id, error: error.message }));
  }
}

async function advance(sandbox: Sandbox, action: Action): Promise<void> {
  const { id } = sandbox;
  if (action) log('sandbox step', { id, action });
  if (action === 'destroy') return removeSandbox(id);
  if (action === 'fetch') return createOrKeep('job', fetchJob(id, issueArchiveUrl(sandbox), config));
  if (action === 'build') return createOrKeep('job', buildJob(id, config));
  if (action !== 'run') return;
  await createOrKeep('service', appService(id));
  await createOrKeep('policy', observerPolicy(id, sandbox.observer, config.observerNamespace));
  await createOrKeep('pod', runPod(id, config));
}

async function removeSandbox(id: string): Promise<void> {
  const selector = `?labelSelector=${encodeURIComponent(`${SANDBOX_LABEL}=${id}`)}`;
  for (const kind of ['job', 'pod', 'service', 'policy', 'claim'] as const) {
    const { items } = await kube<KubeList>('GET', KINDS[kind] + selector);
    const deletions = items.map((item) => kube('DELETE', `${KINDS[kind]}/${item.metadata.name}?propagationPolicy=Background`).catch(ignoreMissing));
    await Promise.all(deletions);
  }
  for (const [token, entry] of archiveTokens) if (entry.id === id) archiveTokens.delete(token);
}

function issueArchiveUrl({ id, sha }: Sandbox): string {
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
  const source = `${config.forgejoUrl}/api/v1/repos/${config.repo}/archive/${entry.sha}.tar.gz`;
  const upstream = https.get(source, tlsOptions(), (forgejo) => {
    if (forgejo.statusCode !== HTTP_OK) return reply(response, HTTP_BAD_GATEWAY, { error: `forgejo answered ${forgejo.statusCode}` });
    response.writeHead(HTTP_OK, { 'Content-Type': 'application/gzip' });
    forgejo.pipe(response);
  });
  upstream.on('error', (error) => reply(response, HTTP_BAD_GATEWAY, { error: error.message }));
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
  return new Promise((resolve, reject) => {
    const request = https.request(kubeOptions('GET', path), (response) => {
      readCapped(response).then((text) => {
        if ((response.statusCode ?? HTTP_OK) < HTTP_REDIRECT_START) return resolve(text);
        reject(httpError(response.statusCode ?? HTTP_SERVER_ERROR, text.slice(0, ERROR_CHARS)));
      }, reject);
    });
    request.on('error', reject);
    request.end();
  });
}

function kube<T = unknown>(method: string, path: string, body?: object): Promise<T> {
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
  response.on('end', () => {
    const parsed = JSON.parse(Buffer.concat(chunks).toString() || '{}');
    const status = response.statusCode ?? HTTP_OK;
    if (status < HTTP_REDIRECT_START) return resolve(parsed);
    reject(httpError(status, parsed.message ?? `kubernetes answered ${status}`));
  });
}

function readJson(request: IncomingMessage): Promise<StartRequest> {
  return new Promise((resolve, reject) => collectJson(request, resolve, reject));
}

function reply(response: ServerResponse, status: number, body: object): void {
  if (response.headersSent) {
    response.end();
    return;
  }
  response.writeHead(status, { 'Content-Type': 'application/json' });
  response.end(JSON.stringify(body));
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
