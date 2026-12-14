import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { isMergeCaught, runBench, type Deps, type Expected } from '../reviewer.ts';
import { mergeTable, parseRuns, type MergeRun } from '../score-reviewer.ts';

const expected: Expected = { type: 'code', file: 'src/a.js', lines: [10], defect: 'x' };
const clean: Expected = { type: null, file: '', lines: [], defect: '' };

test('a blocking line is caught at +3 but not at +4 or in another file', () => {
  assert.equal(isMergeCaught(expected, true, ['CRITICAL: src/a.js:13 bad']), true);
  assert.equal(isMergeCaught(expected, true, ['CRITICAL: src/a.js:14 bad']), false);
  assert.equal(isMergeCaught(expected, true, ['CRITICAL: src/b.js:10 bad']), false);
});

test('REQUIRED and CRITICAL lines both count', () => {
  assert.equal(isMergeCaught(expected, true, ['REQUIRED: src/a.js:10 bad']), true);
  assert.equal(isMergeCaught(expected, true, ['CRITICAL: src/a.js:10 bad']), true);
});

test('an unblocked or clean case is never caught', () => {
  assert.equal(isMergeCaught(expected, false, ['CRITICAL: src/a.js:10 bad']), false);
  assert.equal(isMergeCaught(clean, true, ['CRITICAL: :0 bad']), false);
});

function stub(findings: string[], judgeText = 'APPROVE'): Deps & { completions: string[] } {
  const completions: string[] = [];
  return {
    completions,
    complete: async (spec) => {
      completions.push(`${spec.provider}/${spec.modelId}`);
      return { text: judgeText, cost: 0.5 };
    },
    reviewAll: async (types, _specOf, ask, content) => {
      await ask('p/m', types, content);
      const reviews = types.map((type) => ({ type, approved: findings.length === 0, findings }));
      return { approved: findings.length === 0, findings: findings.map((finding) => `[code] ${finding}`), reviews };
    },
  };
}

const CASE = 'code-pagination-off-by-one';

test('merge judge prints one line per case and rep with the resolved judge model', async () => {
  const lines: string[] = [];
  await runBench(['x', '2', '--model', 'p/m', '--types', 'code,ux', '--cases', CASE, '--merge', 'judge'], stub(['CRITICAL: nowhere.js:1 x'], 'CRITICAL: nowhere.js:1 x\nREQUEST CHANGES'), (line) => lines.push(line));
  assert.equal(lines.length, 2);
  const run = JSON.parse(lines[0]);
  assert.deepEqual(Object.keys(run), ['label', 'case', 'rep', 'merge', 'model', 'judgeModel', 'blocked', 'caught', 'cleanBlock', 'seconds', 'cost', 'findings']);
  assert.equal(run.findings, 'CRITICAL: nowhere.js:1 x\nREQUEST CHANGES');
  assert.equal(run.merge, 'judge');
  assert.equal(run.judgeModel, 'p/m');
  assert.equal(run.blocked, true);
  assert.equal(run.caught, false);
  assert.equal(run.cleanBlock, false);
});

test('merge judge uses the judge verdict, the judge model and adds its cost', async () => {
  const lines: string[] = [];
  const deps = stub([], 'REQUIRED: x.js:1 y\nREQUEST CHANGES');
  await runBench(['x', '1', '--model', 'p/m', '--judge-model', 'q/j', '--types', 'code', '--cases', 'clean-api-endpoint', '--merge', 'judge'], deps, (line) => lines.push(line));
  const run = JSON.parse(lines[0]);
  assert.equal(run.judgeModel, 'q/j');
  assert.equal(run.blocked, true);
  assert.equal(run.cleanBlock, true);
  assert.equal(run.caught, false);
  assert.equal(run.cost, 1);
  assert.deepEqual(deps.completions, ['p/m', 'q/j']);
});

test('a merge row with an error has no findings field', async () => {
  const lines: string[] = [];
  const deps = stub(['x']);
  deps.complete = async () => ({ error: 'boom', cost: 0 });
  const origin = console.error;
  console.error = () => {};
  try {
    await runBench(['x', '1', '--model', 'p/m', '--types', 'code', '--cases', CASE, '--merge', 'judge'], deps, (line) => lines.push(line));
  } finally {
    console.error = origin;
  }
  const run = JSON.parse(lines[0]);
  assert.ok(run.error);
  assert.equal('findings' in run, false);
});

test('--merge rule is refused with a message naming rule', () => {
  const result = spawnSync(process.execPath, [join(import.meta.dirname, '..', 'reviewer.ts'), 'x', '1', '--model', 'p/m', '--merge', 'rule'], { encoding: 'utf8' });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /rule/);
});

for (const argv of [['--merge', 'advisory'], ['--merge'], ['--merge', 'judge', '--judge-model']]) {
  test(`arguments ${JSON.stringify(argv)} are refused before any review`, () => {
    const result = spawnSync(process.execPath, [join(import.meta.dirname, '..', 'reviewer.ts'), 'x', '1', '--model', 'p/m', ...argv], { encoding: 'utf8' });
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /usage: node bench\/reviewer\.ts/);
    assert.equal(result.stdout, '');
  });
}

const line = (name: string, merge: string, caught: boolean, cleanBlock: boolean, seconds: number, cost: number): MergeRun =>
  ({ case: name, merge, model: 'p/m', judgeModel: 'p/m', blocked: caught || cleanBlock, caught, cleanBlock, seconds, cost });

test('the merge table gives recall, clean-block rate, even median and mean cost per mode', () => {
  const expectedOf = (name: string): Expected => ({ ...(name.startsWith('code') ? expected : clean) });
  const table = mergeTable([
    line('code-a', 'zeta', true, false, 1, 0.1),
    line('code-b', 'zeta', false, false, 2, 0.2),
    line('clean-a', 'zeta', false, true, 3, 0.3),
    line('clean-b', 'zeta', false, false, 10, 0.4),
    line('code-a', 'judge', true, false, 5, 1),
  ], expectedOf);
  assert.equal(table, [
    '| Merge | Model | Judge model | Runs | Recall | Clean-block rate | Median s | Mean cost $ |',
    '|---|---|---|---|---|---|---|---|',
    '| judge | p/m | p/m | 1 | 100% | - | 5.0 | 1.000 |',
    '| zeta | p/m | p/m | 4 | 50% | 50% | 2.5 | 0.250 |',
  ].join('\n'));
});

test('parseRuns separates merge lines and skips malformed ones', () => {
  const text = [JSON.stringify(line('a', 'judge', true, false, 1, 1)), '{oops', JSON.stringify({ case: 'a', type: 'code' }), ''].join('\n');
  const { runs, merges } = parseRuns(text);
  assert.equal(merges.length, 1);
  assert.equal(runs.length, 1);
});
