import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

// deploy/local.ts runs its command on import, so its source is what can be checked.
const source = readFileSync(new URL('../local.ts', import.meta.url), 'utf8');

test('run starts the factory with HUMAN_TIMEOUT_SECONDS=0 for the orchestrator', () => {
  assert.match(source, /await up\(console\.error, \{ HUMAN_TIMEOUT_SECONDS: '0' \}\)/);
});

test('the up command leaves the orchestrator timeout alone', () => {
  assert.match(source, /if \(command === 'up'\) await up\(\);/);
});
