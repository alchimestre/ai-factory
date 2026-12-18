import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { kubeRequest, useKubeFileReader } from '../kube.ts';

const REQUESTS = 3;
const CLOSED_PORT = '1';

after(() => useKubeFileReader());

test('the CA certificate is read once and the token on every request', async () => {
  const reads: string[] = [];
  let generation = 0;
  useKubeFileReader((path) => {
    reads.push(path);
    return Buffer.from(path.endsWith('/token') ? `token-${++generation}` : 'ca');
  });
  process.env.KUBERNETES_SERVICE_HOST = '127.0.0.1';
  process.env.KUBERNETES_SERVICE_PORT = CLOSED_PORT;
  for (let call = 0; call < REQUESTS; call++) await kubeRequest('GET', '/api').catch(() => undefined);
  assert.equal(reads.filter((path) => path.endsWith('/ca.crt')).length, 1);
  assert.equal(reads.filter((path) => path.endsWith('/token')).length, REQUESTS);
  assert.equal(generation, REQUESTS);
});
