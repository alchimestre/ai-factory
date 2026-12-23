import { test } from 'node:test';
import assert from 'node:assert/strict';
import { inspectSandbox } from '../browser-job.ts';
import type { BrowserConfig, BrowserKube } from '../browser-job.ts';
import { HTTP_NOT_SERVING, notServingMessage } from '../sandbox.ts';
import { InspectionError, OutputTooLarge } from '../inspection.ts';

const CONFIG: BrowserConfig = {
  fetchImage: 'f', buildImage: 'b', buildCommand: 'true', runCommand: 'true', npmRegistry: 'http://npm-cache.agents.svc.cluster.local:4873/',
  browserImage: 'mcr.microsoft.com/playwright:v1.57.0-noble', namespace: 'sandboxes', observerNamespace: 'agents',
};
const ANSWER = JSON.stringify({ inspections: [{ path: '/', screenshot: 'AA', violations: [] }] });
const JOB = '/apis/batch/v1/namespaces/sandboxes/jobs/sb-1-inspect-x';
const POLICY = '/apis/networking.k8s.io/v1/namespaces/sandboxes/networkpolicies/sb-1-inspect-x';

type Call = { method: string; path: string; body?: any };
type Handlers = { claim?: unknown; job?: unknown; logs?: () => Promise<string>; createJob?: unknown; pod?: object };
function stub(handlers: Handlers = {}) {
  const calls: Call[] = [];
  let clock = 0;
  const k: BrowserKube = {
    async kube<T>(method: string, path: string, body?: object): Promise<T> {
      calls.push({ method, path, body });
      if (method === 'GET' && path.endsWith('/persistentvolumeclaims/sb-1')) {
        if (handlers.claim === 'missing') throw Object.assign(new Error('not found'), { status: 404 });
        return {} as T;
      }
      if (method === 'GET' && path.endsWith('/pods/sb-1-run')) return { metadata: { name: 'sb-1-run' }, status: handlers.pod ?? { podIP: '10.1.2.3', phase: 'Running', conditions: [{ type: 'Ready', status: 'True' }] } } as T;
      if (method === 'GET' && path === JOB) return (handlers.job ?? { metadata: { name: 'j' }, status: { conditions: [{ type: 'Complete', status: 'True' }] } }) as T;
      if (method === 'GET' && path.includes('/pods?')) return { items: [{ metadata: { name: 'pod-1' } }] } as T;
      if (method === 'POST' && path.endsWith('/jobs') && handlers.createJob === 'fail') throw new Error('quota');
      return {} as T;
    },
    logs: handlers.logs ?? (async () => ANSWER),
    sleep: async (ms) => { clock += ms; },
    now: () => clock,
    log: () => undefined,
  };
  return { calls, k };
}
const bothDeleted = (calls: Call[]) => {
  const paths = calls.filter((call) => call.method === 'DELETE').map((call) => call.path);
  assert.ok(paths.some((path) => path.startsWith(JOB)), 'job deleted');
  assert.ok(paths.includes(POLICY), 'policy deleted');
};
const statusIs = (status: number) => (error: InspectionError) => error.status === status;

test('an inspection answers the browser log and deletes the job and its policy', async () => {
  const { calls, k } = stub();
  const result = await inspectSandbox('sb-1', {}, k, CONFIG, 'x');
  assert.equal((result.inspections[0] as { path: string }).path, '/');
  bothDeleted(calls);
});

test('an inspection parses the result out of a pod log that mixes npm lines, the result and a warning', async () => {
  const { k } = stub({ logs: async () => `added 3 packages in 2s\n\n${ANSWER}\nnpm warn deprecated x\n` });
  const result = await inspectSandbox('sb-1', {}, k, CONFIG, 'x');
  assert.equal((result.inspections[0] as { path: string }).path, '/');
});

test('the job env lists npm_config_cache once, with the /tmp value, when the sandbox sets another', async () => {
  const { calls, k } = stub();
  await inspectSandbox('sb-1', {}, k, { ...CONFIG, env: { npm_config_cache: '/build-cache/npm', KEEP: 'yes' } }, 'x');
  const job = calls.find((call) => call.method === 'POST' && call.path.endsWith('/jobs'))?.body;
  const env = job.spec.template.spec.containers[0].env as { name: string; value: string }[];
  assert.deepEqual(env.filter((entry) => entry.name === 'npm_config_cache'), [{ name: 'npm_config_cache', value: '/tmp/npm-cache' }]);
  assert.equal(env.find((entry) => entry.name === 'KEEP')?.value, 'yes');
  assert.equal(new Set(env.map((entry) => entry.name)).size, env.length);
});

test('the browser job opens the app by pod address and its policy allows only the sandbox app pod, the registry and DNS', async () => {
  const { calls, k } = stub();
  await inspectSandbox('sb-1', {}, k, CONFIG, 'x');
  const job = calls.find((call) => call.method === 'POST' && call.path.endsWith('/jobs'))?.body;
  const env = job.spec.template.spec.containers[0].env as { name: string; value: string }[];
  assert.equal(env.find((entry) => entry.name === 'INSPECT_URL')?.value, 'http://10.1.2.3:8080');
  const policy = calls.find((call) => call.method === 'POST' && call.body?.kind === 'NetworkPolicy' && call.body?.metadata?.name === 'sb-1-inspect-x')?.body;
  assert.deepEqual(policy.spec.policyTypes, ['Egress']);
  const [app, registry, dns, ...rest] = policy.spec.egress;
  assert.deepEqual(rest, []);
  assert.deepEqual(app, { to: [{ podSelector: { matchLabels: { 'factory.example/sandbox': 'sb-1', phase: 'run' } } }], ports: [{ port: 8080, protocol: 'TCP' }] });
  assert.deepEqual(registry.ports, [{ port: 4873, protocol: 'TCP' }]);
  assert.equal(registry.to[0].podSelector.matchLabels.app, 'npm-cache');
  assert.equal(dns.to[0].podSelector.matchLabels['k8s-app'], 'kube-dns');
});

test('an app with no pod address answers 409 with the shared not-serving text', async () => {
  const { k } = stub();
  const noPod: BrowserKube = { ...k, kube: async (method, path, body) => (path.endsWith('/pods/sb-1-run') ? ({} as never) : k.kube(method, path, body)) };
  await assert.rejects(inspectSandbox('sb-1', {}, noPod, CONFIG, 'x'), (error: InspectionError) => error.status === HTTP_NOT_SERVING && error.message === notServingMessage('sb-1'));
});

test('a failed run pod that still has an address answers 409 and creates no job', async () => {
  const { calls, k } = stub({ pod: { podIP: '10.1.2.3', phase: 'Failed' } });
  await assert.rejects(inspectSandbox('sb-1', {}, k, CONFIG, 'x'), (error: InspectionError) => error.status === HTTP_NOT_SERVING && error.message === notServingMessage('sb-1'));
  assert.deepEqual(calls.filter((call) => call.method === 'POST'), []);
});

test('a pending run pod answers 409', async () => {
  const { k } = stub({ pod: { phase: 'Pending' } });
  await assert.rejects(inspectSandbox('sb-1', {}, k, CONFIG, 'x'), (error: InspectionError) => error.status === HTTP_NOT_SERVING && error.message === notServingMessage('sb-1'));
});

test('a running pod that is not ready answers 409', async () => {
  const { k } = stub({ pod: { podIP: '10.1.2.3', phase: 'Running' } });
  await assert.rejects(inspectSandbox('sb-1', {}, k, CONFIG, 'x'), statusIs(HTTP_NOT_SERVING));
});

test('an unknown sandbox id answers 404 and creates nothing', async () => {
  const { calls, k } = stub({ claim: 'missing' });
  await assert.rejects(inspectSandbox('sb-1', {}, k, CONFIG, 'x'), statusIs(404));
  assert.deepEqual(calls.filter((call) => call.method === 'POST'), []);
});

test('a job that fails to start answers an error and both objects are deleted', async () => {
  const { calls, k } = stub({ createJob: 'fail' });
  await assert.rejects(inspectSandbox('sb-1', {}, k, CONFIG, 'x'), /quota/);
  bothDeleted(calls);
});

test('a job that reaches its deadline answers 504 and both objects are deleted', async () => {
  const job = { metadata: { name: 'j' }, status: { conditions: [{ type: 'Failed', status: 'True', reason: 'DeadlineExceeded' }] } };
  const { calls, k } = stub({ job });
  await assert.rejects(inspectSandbox('sb-1', {}, k, CONFIG, 'x'), statusIs(504));
  bothDeleted(calls);
});

test('a job that never finishes answers 504 once the allowance passes', async () => {
  const { calls, k } = stub({ job: { metadata: { name: 'j' }, status: {} } });
  await assert.rejects(inspectSandbox('sb-1', {}, k, CONFIG, 'x'), statusIs(504));
  bothDeleted(calls);
});

test('pod logs past the cap answer 502 saying the output exceeded the cap, and both objects are deleted', async () => {
  const { calls, k } = stub({ logs: async () => { throw new OutputTooLarge(); } });
  await assert.rejects(inspectSandbox('sb-1', {}, k, CONFIG, 'x'), (error: InspectionError) => error.status === 502 && /exceeded/.test(error.message));
  bothDeleted(calls);
});

test('a job whose budget script ran out answers 504', async () => {
  const job = { metadata: { name: 'j' }, status: { conditions: [{ type: 'Failed', status: 'True' }] } };
  const { k } = stub({ job, logs: async () => 'inspection budget exceeded' });
  await assert.rejects(inspectSandbox('sb-1', {}, k, CONFIG, 'x'), statusIs(504));
});
