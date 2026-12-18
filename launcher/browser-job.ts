// The Kubernetes side of an inspection: a browser Job and its NetworkPolicy beside the app, both deleted whatever happens.
import { randomBytes } from 'node:crypto';
import { HTTP_BAD_REQUEST, HTTP_CONFLICT, HTTP_NOT_FOUND } from '../agent/service.ts';
import { SANDBOX_LABEL, APP_PORT, HTTP_NOT_SERVING, MS_PER_SECOND, notServingMessage, podState, deadlineExceeded, inspectionEgress, inspectionJob, inspectionPolicy, jobState, kubePaths } from './sandbox.ts';
import type { KubeObject, SandboxConfig } from './sandbox.ts';
import {
  browserCommand, browserEnv, BUDGET_MESSAGE, INSPECTION_DEADLINE_MS, InspectionError, InspectionTimeout, inspectionStatus, parseInspections, parsePaths, TOTAL_DEADLINE_MS,
} from './inspection.ts';

const POLL_MS = 1_000;
const ERROR_CHARS = 1_000;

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

const statusOf = (error: unknown) => (error as { status?: number }).status;

export async function inspectSandbox(id: string, body: { paths?: unknown }, k: BrowserKube, config: BrowserConfig, suffix: string = randomBytes(4).toString('hex')) {
  const requested = parsePaths(body);
  if (typeof requested === 'string') throw new InspectionError(HTTP_BAD_REQUEST, requested);
  const kinds = kubePaths(config.namespace);
  await k.kube('GET', `${kinds.claim}/${id}`).catch((error: unknown) => {
    if (statusOf(error) === HTTP_NOT_FOUND) throw new InspectionError(HTTP_NOT_FOUND, `no sandbox ${id}`);
    throw error;
  });
  const app = await k.kube<KubeObject>('GET', `${kinds.pod}/${id}-run`).catch((error: unknown) => {
    if (statusOf(error) === HTTP_NOT_FOUND) return undefined;
    throw error;
  });
  const appIp = app?.status?.podIP;
  if (podState(app) !== 'ready' || !appIp) throw new InspectionError(HTTP_NOT_SERVING, notServingMessage(id));
  const name = `${id}-inspect-${suffix}`;
  const job = inspectionJob(id, name, browserEnv(`http://${appIp}:${APP_PORT}`, requested), config.browserImage, browserCommand(config.browserImage), TOTAL_DEADLINE_MS / MS_PER_SECOND, config);
  try {
    await createOrKeep(k, kinds.policy, inspectionPolicy(id));
    await k.kube('POST', kinds.policy, inspectionEgress(id, name, config.npmRegistry, config.observerNamespace));
    await k.kube('POST', kinds.job, job);
    return parseInspections(await browserOutput(id, name, k, kinds));
  } catch (error) {
    const status = inspectionStatus(error);
    if (status) throw new InspectionError(status, (error as Error).message);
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

async function browserOutput(id: string, name: string, k: BrowserKube, kinds: ReturnType<typeof kubePaths>): Promise<string> {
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
