import { test } from 'node:test';
import assert from 'node:assert/strict';
import { reviewAll, reviewBlocks } from '../../agent/reviewer.ts';
import { runBench, type Deps, type Expected } from '../reviewer.ts';
import { labelSummary, scoreTable, type Run } from '../score-reviewer.ts';

const CODE_CASE = 'code-pagination-off-by-one';
const CLEAN_CASE = 'clean-api-endpoint';

function depsWith(complete: Deps['complete']): Deps {
  return { reviewAll, complete };
}

async function rows(argv: string[], deps: Deps) {
  const lines: string[] = [];
  await runBench(argv, deps, (line) => lines.push(line));
  return lines.map((line) => JSON.parse(line));
}

test('a throwing model call gives an error row per type and the run goes on to the next case', async () => {
  let calls = 0;
  const result = await rows(['x', '1', '--model', 'p/m', '--types', 'code,safety', '--cases', `${CODE_CASE},${CLEAN_CASE}`], depsWith(async () => {
    calls++;
    if (calls === 1) throw new Error('boom');
    return { text: 'APPROVE', cost: 0.1 };
  }));
  assert.equal(result.length, 4);
  const failed = result.filter((row) => row.error);
  assert.equal(failed.length, 2);
  assert.deepEqual(failed.map((row) => row.type).sort(), ['code', 'safety']);
  assert.match(failed[0].error, /boom/);
  assert.equal(failed[0].caught, false);
  assert.equal(failed[0].falseBlock, false);
  assert.equal(result.filter((row) => !row.error).length, 2);
});

test('an error answer from the model is also written as error rows', async () => {
  const result = await rows(['x', '1', '--model', 'p/m', '--types', 'code', '--cases', CODE_CASE], depsWith(async () => ({ error: 'rate limited', cost: 0 })));
  assert.equal(result.length, 1);
  assert.match(result[0].error, /rate limited/);
});

test('a grouped call puts its cost and seconds on the first type only', async () => {
  const result = await rows(['x', '1', '--model', 'p/m', '--types', 'code,safety', '--cases', CODE_CASE], depsWith(async () => {
    await new Promise((resolve) => setTimeout(resolve, 5));
    return { text: '## code\nAPPROVE\n## safety\nAPPROVE', cost: 0.4 };
  }));
  assert.equal(result.length, 2);
  assert.equal(result[0].type, 'code');
  assert.equal(result[0].cost, 0.4);
  assert.ok(result[0].seconds > 0);
  assert.equal(result[1].cost, 0);
  assert.equal(result[1].seconds, 0);
});

test('a malformed verdict line is scored as reviewBlocks decides', async () => {
  const text = 'looks fine\nREQUEST CHANGES.';
  const result = await rows(['x', '1', '--model', 'p/m', '--types', 'code', '--cases', CLEAN_CASE], depsWith(async () => ({ text, cost: 0 })));
  const blocked = reviewBlocks({ approved: false, findings: [], reviews: [] });
  assert.equal(result[0].falseBlock, blocked);
  assert.equal(blocked, true);
});

const expectedOf = (name: string): Expected => ({ type: name.startsWith('code') ? 'code' : null, file: '', lines: [], defect: '' });
const run = (name: string, extra: Partial<Run>): Run => ({ label: 'l', case: name, type: 'code', model: 'p/m', caught: false, falseBlock: false, seconds: 1, cost: 1, ...extra });

test('an error row on a seeded case lowers recall', () => {
  const table = scoreTable([run('code-a', { caught: true }), run('code-b', { error: 'x' })], expectedOf);
  assert.match(table, /\| code \| p\/m \| 2 \| 50% \| - \| 1 \|/);
});

test('an error row on a clean case leaves the block rate numerator and denominator alone', () => {
  const table = scoreTable([run('clean-a', { falseBlock: true }), run('clean-b', {}), run('clean-c', { error: 'x' })], expectedOf);
  assert.match(table, /\| code \| p\/m \| 3 \| - \| 50% \| 1 \|/);
});

test('totals are sums over rows and the summary reports errors per label', () => {
  const runs = [run('code-a', { caught: true, seconds: 2, cost: 0.5 }), run('code-a', { type: 'safety', seconds: 0, cost: 0 }), run('clean-a', { error: 'x', seconds: 1.5, cost: 0.25 })];
  assert.match(scoreTable(runs, expectedOf), /\| code \| p\/m \| 2 \| 100% \| - \| 1 \| 3\.5 \| 0\.750 \|/);
  assert.equal(labelSummary(runs), 'l: errors: 1, seconds: 3.5, cost: $0.750');
});

test('old rows without error score as before', () => {
  const table = scoreTable([run('code-a', { caught: true }), run('clean-a', { falseBlock: true })], expectedOf);
  assert.match(table, /\| code \| p\/m \| 2 \| 100% \| 100% \| 0 \|/);
});
