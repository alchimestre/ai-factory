import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { spawnSync } from 'node:child_process';

const hasBash = !spawnSync('bash', ['-c', 'true']).error;
const bashTest = (name: string, fn: () => void) => test(name, { skip: !hasBash && 'bash not installed' }, fn);

const SCRIPT = new URL('../suffix-features.sh', import.meta.url).pathname;
const suffixed = (suffix: string, input: string) => execFileSync('bash', [SCRIPT, suffix], { input, encoding: 'utf8' });

bashTest('every feature name on the first line takes the run suffix', () => {
  assert.equal(suffixed('-42', 'Features: a, b\nstep notes\n'), 'Features: a-42, b-42\nstep notes\n');
});

bashTest('names without spaces after the commas are suffixed too', () => {
  assert.equal(suffixed('-7', 'Features: a,b\n'), 'Features: a-7, b-7\n');
});

bashTest('a file without a Features line passes through', () => {
  assert.equal(suffixed('-7', 'other\n'), 'other\n');
});

test('the orchestrator script pushes journeys and does not count e2e as a feature', () => {
  const script = readFileSync(new URL('../orchestrator.sh', import.meta.url), 'utf8');
  assert.match(script, /\[ "\$set_name" = e2e \] && continue/);
  assert.match(script, /-type d ! -name e2e/);
  assert.match(script, /push-scenarios\.sh" "e2e\/\$journey"/);
});
