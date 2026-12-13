// The Kubernetes side of an inspection: a browser Job and its NetworkPolicy beside the app, both deleted whatever happens.
import { randomBytes } from 'node:crypto';
import { SANDBOX_LABEL, APP_PORT, HTTP_NOT_SERVING, notServingMessage, deadlineExceeded, inspectionEgress, inspectionJob, inspectionPolicy, jobState } from './sandbox.ts';
import type { KubeObject, SandboxConfig } from './sandbox.ts';
import {
  browserCommand, browserEnv, BUDGET_MESSAGE, INSPECTION_DEADLINE_MS, INSTALL_DEADLINE_MS, InspectionError, InspectionTimeout, OutputTooLarge, parseInspections, parsePaths,
} from './inspection.ts';

const HTTP_BAD_REQUEST = 400;
const HTTP_NOT_FOUND = 404;
const HTTP_CONFLICT = 409;
const HTTP_BAD_GATEWAY = 502;
const HTTP_GATEWAY_TIMEOUT = 504;
const MS_PER_SECOND = 1_000;
const POLL_MS = 1_000;
const ERROR_CHARS = 1_000;
const TOTAL_DEADLINE_MS = INSTALL_DEADLINE_MS + INSPECTION_DEADLINE_MS;

// The cluster calls an inspection needs; the launcher passes the real ones, tests pass stubs.
export interface BrowserKube {
  kube<T = unknown>(method: string, path: string, body?: object): Promise<T>;
  // A pod's log; rejects with OutputTooLarge when it passes the cap.
  logs(path: string): Promise<string>;
  sleep(ms: number): Promise<void>;
  now(): number;
  log(message: string, fields: object): void;
}
export type BrowserConfig = SandboxConfig & { browserImage: string; namespace: string; observerNamespace: string };

function paths(namespace: string) {
  return {
    claim: `/api/v1/namespaces/${namespace}/persistentvolumeclaims`,
    job: `/apis/batch/v1/namespaces/${namespace}/jobs`,
    pod: `/api/v1/namespaces/${namespace}/pods`,
    policy: `/apis/networking.k8s.io/v1/namespaces/${namespace}/networkpolicies`,
  };
}

const statusOf = (error: unknown) => (error as { status?: number }).status;

export async function inspectSandbox(id: string, body: { paths?: unknown }, k: BrowserKube, config: BrowserConfig, suffix: string = randomBytes(4).toString('hex')) {
  const requested = parsePaths(body);
  if (typeof requested === 'string') throw new InspectionError(HTTP_BAD_REQUEST, requested);
  const kinds = paths(config.namespace);
  await k.kube('GET', `${kinds.claim}/${id}`).catch((error: unknown) => {
    if (statusOf(error) === HTTP_NOT_FOUND) throw new InspectionError(HTTP_NOT_FOUND, `no sandbox ${id}`);
    throw error;
  });
  const app = await k.kube<KubeObject>('GET', `${kinds.pod}/${id}-run`).catch((error: unknown) => {
    if (statusOf(error) === HTTP_NOT_FOUND) return undefined;
    throw error;
  });
  const appIp = app?.status?.podIP;
  if (!appIp) throw new InspectionError(HTTP_NOT_SERVING, notServingMessage(id));
  const name = `${id}-inspect-${suffix}`;
  const job = inspectionJob(id, name, browserEnv(`http://${appIp}:${APP_PORT}`, requested), config.browserImage, browserCommand(config.browserImage), TOTAL_DEADLINE_MS / MS_PER_SECOND, config);
  try {
    await createOrKeep(k, kinds.policy, inspectionPolicy(id));
    await k.kube('POST', kinds.policy, inspectionEgress(id, name, appIp, config.npmRegistry, config.observerNamespace));
    await k.kube('POST', kinds.job, job);
    return parseInspections(await browserOutput(id, name, k, kinds));
  } catch (error) {
    if (error instanceof InspectionTimeout) throw new InspectionError(HTTP_GATEWAY_TIMEOUT, error.message);
    if (error instanceof OutputTooLarge) throw new InspectionError(HTTP_BAD_GATEWAY, error.message);
    throw error;
  } finally {
    await remove(k, `${kinds.job}/${name}?propagationPolicy=Background`, name);
    await remove(k, `${kinds.policy}/${name}`, name);
  }
}

async function createOrKeep(k: BrowserKube, path: string, body: object): Promise<void> {
  await k.kube('POST', path, body).catch((error: unknown) => {
    if (statusOf(error) !== HTTP_CONFLICT) throw error;
  });
}

async function remove(k: BrowserKube, path: string, name: string): Promise<void> {
  await k.kube('DELETE', path).catch((error: Error) => {
    if (statusOf(error) !== HTTP_NOT_FOUND) k.log('browser cleanup failed', { name, path, error: error.message });
  });
}

async function browserOutput(id: string, name: string, k: BrowserKube, kinds: ReturnType<typeof paths>): Promise<string> {
  const deadline = k.now() + TOTAL_DEADLINE_MS + POLL_MS * 10;
  while (k.now() < deadline) {
    const job = await k.kube<KubeObject>('GET', `${kinds.job}/${name}`);
    const state = jobState(job);
    if (deadlineExceeded(job)) throw new InspectionTimeout(`the browser took longer than ${TOTAL_DEADLINE_MS / MS_PER_SECOND} s`);
    if (state === 'succeeded' || state === 'failed') {
      const selector = `?labelSelector=${encodeURIComponent(`${SANDBOX_LABEL}=${id},job-name=${name}`)}`;
      const pod = (await k.kube<{ items: KubeObject[] }>('GET', kinds.pod + selector)).items[0]?.metadata.name;
      const output = pod ? await k.logs(`${kinds.pod}/${pod}/log`) : '';
      if (state === 'succeeded') return output;
      if (output.includes(BUDGET_MESSAGE)) throw new InspectionTimeout(`the inspection took longer than ${INSPECTION_DEADLINE_MS / MS_PER_SECOND} s`);
      throw new Error(`the browser failed: ${output.slice(-ERROR_CHARS)}`);
    }
    await k.sleep(POLL_MS);
  }
  throw new InspectionTimeout(`the browser took longer than ${TOTAL_DEADLINE_MS / MS_PER_SECOND} s`);
}
