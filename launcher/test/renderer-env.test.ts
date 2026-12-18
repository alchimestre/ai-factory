import { test } from 'node:test';
import assert from 'node:assert/strict';
import { browserCommand, DEFAULT_BROWSER_IMAGE } from '../inspection.ts';
import { renderEnv } from '../renderer.ts';

test('the renderer keeps its npm cache under /tmp', () => {
  assert.ok(renderEnv(8080, 8090).npm_config_cache.startsWith('/tmp/'));
});

test('the browser install does not suppress its errors', () => {
  assert.doesNotMatch(browserCommand(DEFAULT_BROWSER_IMAGE), /--silent/);
});
