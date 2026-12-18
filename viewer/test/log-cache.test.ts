import assert from 'node:assert/strict';
import { afterEach, beforeEach, test } from 'node:test';
import { useKubeFakes } from '../kube.ts';
import { testing } from '../server.ts';

const WITHIN_CACHE_MS = 1_999;
const CACHE_MS = 2_000;
const START_MS = 10_000;

let clock = START_MS;
let fetches = 0;
let failNext = false;

beforeEach(() => {
  clock = START_MS;
  fetches = 0;
  failNext = false;
  testing.now = () => clock;
  testing.sandboxLogCache.clear();
  testing.factories.set('f', { name: 'f', pods: [], sandboxes: [{ id: 's1', phases: { run: 'running' } }], calls: [], activity: {}, features: [] } as never);
  useKubeFakes({
    request: async () => ({ items: [{ metadata: { name: 'pod-run', labels: { phase: 'run' } } }] }),
    text: async () => {
      fetches++;
      if (failNext) throw new Error('log unavailable');
      return `line ${fetches}\n`;
    },
  });
});

afterEach(() => {
  testing.now = () => Date.now();
  testing.factories.delete('f');
  useKubeFakes();
});

test('two requests within the cache time make one upstream fetch', async () => {
  const first = await testing.linesOf('f', 's1');
  clock += WITHIN_CACHE_MS;
  assert.deepEqual(await testing.linesOf('f', 's1'), first);
  assert.equal(fetches, 1);
});

test('a request after the cache time fetches again', async () => {
  await testing.linesOf('f', 's1');
  clock += CACHE_MS;
  assert.deepEqual(await testing.linesOf('f', 's1'), ['== run: running ==', 'line 2']);
  assert.equal(fetches, 2);
});

test('a failed fetch is not cached', async () => {
  failNext = true;
  assert.deepEqual(await testing.linesOf('f', 's1'), ['== run: running ==', 'log unavailable']);
  failNext = false;
  assert.deepEqual(await testing.linesOf('f', 's1'), ['== run: running ==', 'line 2']);
  assert.equal(fetches, 2);
});
