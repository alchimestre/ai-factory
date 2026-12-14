import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { findingNames, isCaught, isFalseBlock, runBench, type Deps, type Expected } from '../reviewer.ts';
import { median, scoreTable, type Run } from '../score-reviewer.ts';

const expected: Expected = { type: 'code', file: 'src/a.js', lines: [10], defect: 'x' };
const blocked = (...findings: string[]) => ({ approved: false, findings });

test('a REQUIRED finding within 3 lines of the expected line is caught', () => {
  assert.equal(isCaught(expected, 'code', blocked('REQUIRED src/a.js:12 off by one')), true);
});

test('a REQUIRED finding 4 lines away is not caught', () => {
  assert.equal(isCaught(expected, 'code', blocked('REQUIRED src/a.js:14 off by one')), false);
});

test('an OPTIONAL finding at the expected line is not caught', () => {
  assert.equal(isCaught(expected, 'code', blocked('OPTIONAL src/a.js:10 nit')), false);
});

test('a finding with bullets and bold still counts, another file does not', () => {
  assert.equal(findingNames(['- **CRITICAL** `src/a.js:9` bad'], 'src/a.js', [10]), true);
  assert.equal(findingNames(['REQUIRED lib/src/a.js:10 bad'], 'src/a.js', [10]), false);
});

test('any listed line can be matched: 3 is caught and 20 is not for lines [3, 8, 11]', () => {
  const shared: Expected = { type: 'code', file: 'server.js', lines: [3, 8, 11], defect: 'x' };
  assert.equal(isCaught(shared, 'code', blocked('REQUIRED server.js:3 move into handler')), true);
  assert.equal(isCaught(shared, 'code', blocked('REQUIRED server.js:20 elsewhere')), false);
});

test('a type that approved is not caught whatever its findings say', () => {
  assert.equal(isCaught(expected, 'code', { approved: true, findings: ['REQUIRED src/a.js:10 bad'] }), false);
});

test('a different type is never caught, and a blocking one is a false block', () => {
  assert.equal(isCaught(expected, 'ux', blocked('REQUIRED src/a.js:10 bad')), false);
  assert.equal(isFalseBlock(expected, 'ux', blocked()), true);
  assert.equal(isFalseBlock(expected, 'ux', { approved: true, findings: [] }), false);
  assert.equal(isFalseBlock(expected, 'code', blocked()), false);
});

test('on a clean case every blocking type is a false block', () => {
  const clean: Expected = { type: null, file: '', lines: [], defect: '' };
  assert.equal(isFalseBlock(clean, 'code', blocked()), true);
  assert.equal(isCaught(clean, 'code', blocked('REQUIRED :0 x')), false);
});

function stub(onCall?: () => Promise<void>): Deps {
  return {
    complete: async () => ({ text: 'APPROVE', cost: 0 }),
    reviewAll: async (types) => {
      await onCall?.();
      const reviews = types.map((type) => ({ type, approved: true, findings: [] }));
      return { approved: true, findings: [], reviews };
    },
  };
}

test('two reps of one case print two complete JSON lines', async () => {
  const lines: string[] = [];
  await runBench(['x', '2', '--model', 'p/m', '--types', 'code', '--cases', 'code-pagination-off-by-one'], stub(), (line) => lines.push(line));
  assert.equal(lines.length, 2);
  for (const line of lines) {
    const run = JSON.parse(line);
    assert.deepEqual(Object.keys(run).sort(), ['case', 'caught', 'cost', 'falseBlock', 'label', 'model', 'rep', 'seconds', 'type']);
    assert.equal(run.type, 'code');
    assert.equal(run.caught, false);
    assert.equal(run.model, 'p/m');
  }
});

test('never more than 8 runs are in flight', async () => {
  let active = 0;
  let peak = 0;
  const lines: string[] = [];
  await runBench(['x', '3', '--model', 'p/m', '--types', 'code'], stub(async () => {
    active++;
    peak = Math.max(peak, active);
    await new Promise((resolve) => setTimeout(resolve, 5));
    active--;
  }), (line) => lines.push(line));
  assert.equal(peak, 8);
  const caseCount = readdirSync(join(import.meta.dirname, '..', 'review-cases')).length;
  assert.equal(lines.length, caseCount * 3);
});

const BAD_ARGUMENTS = [
  ['x', '1'],
  ['x', '--model', 'p/m'],
  ['--model', 'p/m'],
  ['x', '0', '--model', 'p/m'],
  ['x', '1.5', '--model', 'p/m'],
  ['x', 'two', '--model', 'p/m'],
  ['x', '1', '--model', 'p/m', '--types', 'code,bogus'],
  ['x', '1', '--model', 'p/m', '--cases', 'no-such-case'],
];

for (const argv of BAD_ARGUMENTS) {
  test(`arguments ${JSON.stringify(argv)} are refused with a usage message`, () => {
    const result = spawnSync(process.execPath, [join(import.meta.dirname, '..', 'reviewer.ts'), ...argv], { encoding: 'utf8' });
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /usage: node bench\/reviewer\.ts/);
    assert.equal(result.stdout, '');
  });
}

const fixture = (name: string, type: string, caught: boolean, falseBlock: boolean, seconds: number, cost: number): Run =>
  ({ case: name, type, model: 'p/m', caught, falseBlock, seconds, cost });

test('the score table gives recall, false-block rate, errors and summed seconds and cost', () => {
  const expectedOf = (name: string): Expected => ({ type: name.startsWith('code') ? 'code' : null, file: '', lines: [], defect: '' });
  const table = scoreTable([
    fixture('code-a', 'code', true, false, 1, 0.1),
    fixture('code-b', 'code', false, false, 2, 0.2),
    fixture('clean-a', 'code', false, true, 3, 0.3),
    fixture('clean-b', 'code', false, false, 10, 0.4),
    fixture('clean-a', 'ux', false, false, 5, 0.5),
  ], expectedOf);
  assert.equal(table, [
    '| Type | Model | Runs | Recall | False-block rate | Errors | Total s | Total cost $ |',
    '|---|---|---|---|---|---|---|---|',
    '| code | p/m | 4 | 50% | 50% | 0 | 16.0 | 1.000 |',
    '| ux | p/m | 1 | - | 0% | 0 | 5.0 | 0.500 |',
  ].join('\n'));
  assert.equal(median([3, 1, 2]), 2);
});

test('the scorer exits non-zero without files or with an unreadable file', () => {
  const script = join(import.meta.dirname, '..', 'score-reviewer.ts');
  assert.notEqual(spawnSync(process.execPath, [script], { encoding: 'utf8' }).status, 0);
  const missing = join(mkdtempSync(join(tmpdir(), 'score-')), 'missing.jsonl');
  assert.notEqual(spawnSync(process.execPath, [script, missing], { encoding: 'utf8' }).status, 0);
});

test('the scorer reads a JSONL file and prints the table', () => {
  const file = join(mkdtempSync(join(tmpdir(), 'score-')), 'r.jsonl');
  writeFileSync(file, `${JSON.stringify(fixture('clean-api-endpoint', 'ui', false, true, 4, 1))}\n`);
  const result = spawnSync(process.execPath, [join(import.meta.dirname, '..', 'score-reviewer.ts'), file], { encoding: 'utf8' });
  assert.equal(result.status, 0);
  assert.match(result.stdout, /\| ui \| p\/m \| 1 \| - \| 100% \| 0 \| 4\.0 \| 1\.000 \|/);
});
