import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const bench = join(import.meta.dirname, '..');
const fixtures = join(import.meta.dirname, 'fixtures');

function output(script: string, fixture: string): string {
  const result = spawnSync(process.execPath, [join(bench, script), join(fixtures, fixture)], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  return result.stdout;
}

test('score.ts prints the golden table for the fixed fixture', () => {
  assert.equal(output('score.ts', 'score.jsonl'), readFileSync(join(fixtures, 'score.golden.txt'), 'utf8'));
});

test('score-orchestrator.ts prints the golden table for the fixed fixture', () => {
  assert.equal(output('score-orchestrator.ts', 'score-orchestrator.jsonl'), readFileSync(join(fixtures, 'score-orchestrator.golden.txt'), 'utf8'));
});

test('score-reviewer.ts prints the golden tables, with merge rows grouped without the merge key', () => {
  assert.equal(output('score-reviewer.ts', 'score-reviewer.jsonl'), readFileSync(join(fixtures, 'score-reviewer.golden.txt'), 'utf8'));
});
