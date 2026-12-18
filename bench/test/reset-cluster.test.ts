import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

const SCRIPT = new URL('../reset-cluster.sh', import.meta.url).pathname;
const RUN = new URL('../run.sh', import.meta.url).pathname;
const hasBash = spawnSync('bash', ['--version']).status === 0;

test('reset-cluster without a namespace exits 2 with a usage message', { skip: !hasBash }, () => {
  const result = spawnSync('bash', [SCRIPT], { encoding: 'utf8' });
  assert.equal(result.status, 2);
  assert.match(result.stderr, /usage/);
});

test('reset-cluster selects only by the factory.agent label and names no role', () => {
  const text = readFileSync(SCRIPT, 'utf8');
  assert.match(text, /factory\.agent=true/);
  assert.doesNotMatch(text, /forgejo|npm-cache|coder|planner|orchestrator|reviewer|judge|launcher/);
});

test('run.sh resets the cluster before each single-rep coder run', () => {
  const text = readFileSync(RUN, 'utf8');
  const reset = text.indexOf('reset-cluster.sh');
  assert.ok(reset > text.indexOf('for rep in $(seq 1 "$reps")'));
  assert.ok(text.indexOf('bench/coder.ts') > reset);
});
