import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';

Object.assign(process.env, {
  FACTORY_TOKEN: 'secret',
  ORCHESTRATOR: 'orchestrator',
  OBSERVERS: 'obs',
  AGENTS_NAMESPACE: 'agents',
  SANDBOX_NAMESPACE: 'sandboxes',
  GIT_URL: 'https://git.invalid',
  CODE_REPO: 'o/r',
  POD_IP: '127.0.0.1',
  FETCH_IMAGE: 'fetch',
  BUILD_IMAGE: 'build',
  BUILD_COMMAND: 'true',
  RUN_COMMAND: 'true',
  NPM_REGISTRY: 'http://registry.invalid',
});
// The launcher reads its environment when loaded, so it is imported after the environment is set.
const { testing } = await import('../launcher.ts');
const { SANDBOX_LABEL, OWNER_LABEL, workClaim, kubePaths } = await import('../sandbox.ts');

const SHA = 'd'.repeat(40);
const OBSERVER = 'obs';
const NAMESPACE = 'sandboxes';
const HTTP_CONFLICT = 409;
const ONE_HOUR_MS = 3_600_000;
const paths = kubePaths(NAMESPACE);

type Labelled = { metadata: { name: string; labels?: Record<string, string> }; status?: object };
type Call = { method: string; path: string; body?: Labelled };

// A Kubernetes holding objects per collection path; it records every call and refuses a second create of a name.
function fakeCluster() {
  const calls: Call[] = [];
  const created: Call[] = [];
  const store = new Map<string, Labelled[]>();
  const items = (collection: string) => store.get(collection) ?? [];
  const kube = async <T>(method: string, path: string, body?: object): Promise<T> => {
    calls.push({ method, path, body: body as Labelled | undefined });
    const [route, query = ''] = path.split('?');
    if (route.includes('/statefulsets/')) return { spec: { replicas: 1 } } as T;
    if (method === 'POST') {
      const object = body as Labelled;
      if (items(route).some((item) => item.metadata.name === object.metadata.name)) {
        throw Object.assign(new Error('exists'), { status: HTTP_CONFLICT });
      }
      store.set(route, [...items(route), object]);
      created.push({ method, path, body: object });
      return object as T;
    }
    if (method === 'DELETE') {
      const slash = route.lastIndexOf('/');
      const collection = route.slice(0, slash);
      store.set(collection, items(collection).filter((item) => item.metadata.name !== route.slice(slash + 1)));
      return {} as T;
    }
    const slash = route.lastIndexOf('/');
    const list = items(route);
    if (Object.values(paths).includes(route)) {
      const selector = decodeURIComponent(query.replace('labelSelector=', ''));
      const [key, value] = selector.split('=');
      return { items: list.filter((item) => (selector === '' ? true : value === undefined ? key in (item.metadata.labels ?? {}) : item.metadata.labels?.[key] === value)) } as T;
    }
    return items(route.slice(0, slash)).find((item) => item.metadata.name === route.slice(slash + 1)) as T;
  };
  const kubeText = async () => '';
  testing.setKube(kube, kubeText);
  return { calls, created, store };
}

afterEach(() => testing.resetKube());

const claimFor = (id: string) => workClaim(id, SHA, OBSERVER, Date.now() + ONE_HOUR_MS) as unknown as Labelled;
const complete = { conditions: [{ type: 'Complete', status: 'True' }] };

test('a start for a sandbox whose claim exists returns that claim and creates no second one', async () => {
  const { created, store } = fakeCluster();
  const first = (await testing.start({ sha: SHA, observer: OBSERVER })) as { id: string; expiresAt: number };
  const second = (await testing.start({ sha: SHA, observer: OBSERVER })) as { id: string; expiresAt: number };
  assert.equal(second.id, first.id);
  assert.equal(second.expiresAt, first.expiresAt);
  assert.equal(created.filter((call) => call.path === paths.claim).length, 1);
  assert.equal(store.get(paths.claim)?.length, 1);
});

test('each reconcile pass moves a claim one phase on: fetch, then build, then run', async () => {
  const { created, store } = fakeCluster();
  const id = 'sb-reconcile';
  store.set(paths.claim, [claimFor(id)]);

  await testing.reconcile();
  assert.deepEqual(created.map((call) => call.body?.metadata.name), [`${id}-fetch`]);
  assert.equal(created[0].path, paths.job);

  const [fetchJob] = store.get(paths.job) as Labelled[];
  fetchJob.status = complete;
  created.length = 0;
  await testing.reconcile();
  assert.deepEqual(created.map((call) => call.body?.metadata.name), [`${id}-build`]);
  assert.equal(created[0].path, paths.job);

  const buildJob = (store.get(paths.job) as Labelled[])[1];
  buildJob.status = complete;
  created.length = 0;
  await testing.reconcile();
  assert.deepEqual(created.map((call) => call.path), [paths.service, paths.policy, paths.pod]);
  assert.equal(created[2].body?.metadata.name, `${id}-run`);
});

test('destroy deletes the sandbox\'s second apps before the sandbox\'s own objects', async () => {
  const { calls, store } = fakeCluster();
  const id = 'sb-destroy';
  const appId = `${id}-app-a1`;
  store.set(paths.claim, [{ metadata: { name: id, labels: { [SANDBOX_LABEL]: id } } }]);
  store.set(paths.job, [{ metadata: { name: `${id}-build`, labels: { [SANDBOX_LABEL]: id } } }]);
  store.set(paths.pod, [
    { metadata: { name: `${id}-run`, labels: { [SANDBOX_LABEL]: id } } },
    { metadata: { name: `${appId}-run`, labels: { [SANDBOX_LABEL]: appId, [OWNER_LABEL]: id } } },
  ]);

  await testing.destroy(id);

  const deleted = calls.filter((call) => call.method === 'DELETE').map((call) => call.path.split('?')[0]);
  const appDelete = deleted.indexOf(`${paths.pod}/${appId}-run`);
  assert.notEqual(appDelete, -1);
  const own = [`${paths.job}/${id}-build`, `${paths.pod}/${id}-run`, `${paths.claim}/${id}`].map((path) => deleted.indexOf(path));
  assert.ok(own.every((position) => position > appDelete), `own deletes ${own} must follow app delete ${appDelete}`);
});
