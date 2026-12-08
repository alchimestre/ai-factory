import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createApp, loadRoutes } from '../server.js';

test('GET /api/health answers ok', async () => {
  const server = createApp(await loadRoutes()).listen(0);
  try {
    const response = await fetch(`http://localhost:${server.address().port}/api/health`);
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { ok: true });
  } finally {
    server.close();
  }
});
