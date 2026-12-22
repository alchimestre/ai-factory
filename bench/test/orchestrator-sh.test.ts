import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

const EXEC_MODE = 0o755;
const hasTools = ['bash', 'jq', 'git'].every((tool) => !spawnSync(tool, ['--version']).error);
const script = join(import.meta.dirname, '..', 'orchestrator.sh');

// Fake kubectl: OPERATOR is json | fail | text, LOGS is line | none | fail, FAIL_RESET makes the repository reset fail.
const KUBECTL = `#!/usr/bin/env bash
case " $* " in
  *" get statefulset "*) echo model ;;
  *" bundle create "*) exit 1 ;;
  *" exec forgejo-0 "*) [ -z "\${FAIL_RESET:-}" ] || exit 1; echo x ;;
  *" exec -i forgejo-0 "*) cat > /dev/null; [ -z "\${FAIL_RESET:-}" ] || exit 1 ;;
  *" exec -i operator-0 "*)
    cat > /dev/null
    case "$OPERATOR" in
      json) echo '{"seconds":12,"usage":{"output":5,"cost":0.5},"plannerUsage":{"output":1,"cost":0.1},"state":"done","report":"ok"}' ;;
      text) echo 'not json' ;;
      *) exit 1 ;;
    esac ;;
  *" logs orchestrator-0 "*)
    case "$LOGS" in
      line) echo '{"event":"delivered","feature":"a-234567","rounds":2,"delivered":true}' ;;
      none) echo '{"event":"delivered","feature":"other-1","rounds":2,"delivered":true}' ;;
      *) exit 1 ;;
    esac ;;
esac
`;
const DATE = `#!/usr/bin/env bash
if [ "$1" = +%s ]; then echo 1234567; else exec /bin/date "$@"; fi
`;

function runScript(env: { OPERATOR: string; LOGS: string; FAIL_RESET?: string }, reps: number) {
  const dir = mkdtempSync(join(tmpdir(), 'orchestrator-sh-'));
  for (const [name, body] of [['kubectl', KUBECTL], ['date', DATE]]) {
    writeFileSync(join(dir, name), body);
    chmodSync(join(dir, name), EXEC_MODE);
  }
  const results = join(dir, 'results.jsonl');
  const childEnv: NodeJS.ProcessEnv = { ...process.env, ...env, FACTORY: 'ns', PATH: dir + ':' + process.env.PATH };
  delete childEnv.NODE_TEST_CONTEXT;
  const result = spawnSync('bash', [script, 'toolbox', results, String(reps)], { env: childEnv, encoding: 'utf8' });
  const records = existsSync(results) ? readFileSync(results, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line)) : [];
  return { status: result.status, records, stderr: result.stderr };
}

const skip = !hasTools && 'bash, jq or git not installed';

test('a normal run writes the record without an error key and exits 0', { skip }, () => {
  const { status, records, stderr } = runScript({ OPERATOR: 'json', LOGS: 'line' }, 1);
  assert.equal(status, 0, stderr);
  assert.equal(records.length, 1);
  assert.equal(records[0].delivered, 1);
  assert.equal(records[0].rounds, 2);
  assert.equal(records[0].seconds, 12);
  assert.equal(records[0].report, 'ok');
  assert.equal('error' in records[0], false);
});

test('a run whose log has no line for it is recorded as delivering nothing and exits 0', { skip }, () => {
  const { status, records, stderr } = runScript({ OPERATOR: 'json', LOGS: 'none' }, 1);
  assert.equal(status, 0, stderr);
  assert.equal(records.length, 1);
  assert.equal(records[0].delivered, 0);
  assert.equal(records[0].rounds, 0);
  assert.equal(records[0].factoryErrors, 0);
  assert.deepEqual(records[0].usage, { output: 5, cost: 0.5 });
  assert.equal('error' in records[0], false);
});

for (const operator of ['fail', 'text']) {
  test(`an operator call that ${operator === 'fail' ? 'fails' : 'prints non-JSON'} leaves a null record for each rep and exits 1`, { skip }, () => {
    const { status, records } = runScript({ OPERATOR: operator, LOGS: 'line' }, 2);
    assert.equal(status, 1);
    assert.equal(records.length, 2);
    for (const record of records) {
      for (const field of ['seconds', 'usage', 'plannerUsage', 'state', 'report']) assert.equal(record[field], null);
      assert.match(record.error, /operator call/);
    }
  });
}

test('an unreadable log leaves a record with no events and an error, and exits 1', { skip }, () => {
  const { status, records } = runScript({ OPERATOR: 'json', LOGS: 'fail' }, 1);
  assert.equal(status, 1);
  assert.equal(records.length, 1);
  assert.equal(records[0].delivered, 0);
  assert.match(records[0].error, /log/);
  assert.equal(records[0].seconds, 12);
});

test('when the operator call and the log both fail, one operator error is recorded', { skip }, () => {
  const { records } = runScript({ OPERATOR: 'fail', LOGS: 'fail' }, 1);
  assert.equal(records.length, 1);
  assert.match(records[0].error, /operator call/);
});

test('a failure before the specification is sent writes no record and exits non-zero', { skip }, () => {
  const { status, records } = runScript({ OPERATOR: 'json', LOGS: 'line', FAIL_RESET: '1' }, 1);
  assert.notEqual(status, 0);
  assert.equal(records.length, 0);
});

test('score-orchestrator.ts counts a null-usage record and prints empty cells for a group with no measured run', { skip: false }, () => {
  const dir = mkdtempSync(join(tmpdir(), 'score-null-'));
  const file = join(dir, 'results.jsonl');
  const nullRun = { features: 2, delivered: 0, rounds: 0, factoryErrors: 0, seconds: null, usage: null, plannerUsage: null };
  const lines = [
    { label: 'A', ...nullRun },
    { label: 'B', ...nullRun },
    { label: 'B', ...nullRun, seconds: 10, usage: { output: 100, cost: 1 } },
  ];
  writeFileSync(file, lines.map((line) => JSON.stringify(line)).join('\n') + '\n');
  const childEnv: NodeJS.ProcessEnv = { ...process.env };
  delete childEnv.NODE_TEST_CONTEXT;
  const result = spawnSync(process.execPath, [join(import.meta.dirname, '..', 'score-orchestrator.ts'), file], { env: childEnv, encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  const rows = result.stdout.split('\n').filter((row) => row.startsWith('| A') || row.startsWith('| B'));
  assert.equal(rows[0], '| A | 1 | 0/2 (0%) |  | 0 |  |  |  |  |');
  assert.equal(rows[1], '| B | 2 | 0/4 (0%) |  | 0 | 10 | 100 | 1.000 | 0.000 |');
});
