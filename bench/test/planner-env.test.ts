import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';

test('planner.ts fails with the required() error when PLANNER_URL is unset', () => {
  const { PLANNER_URL: _unset, ...env } = process.env;
  const result = spawnSync(process.execPath, [join(import.meta.dirname, '..', 'planner.ts'), 'x'], { encoding: 'utf8', env });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /PLANNER_URL is required/);
});
