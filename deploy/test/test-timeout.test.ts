import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

export function checkTestScript(script: string): string[] {
  const problems: string[] = [];
  const m = /--test-timeout(?:=|\s+)(\S+)/.exec(script);
  if (!m) {
    problems.push('missing --test-timeout');
  } else {
    const n = Number(m[1]);
    if (!/^\d+$/.test(m[1]) || !Number.isSafeInteger(n) || n <= 0 || n > 60000) {
      problems.push('test-timeout above 60000');
    }
  }
  if (!/--test-force-exit(\s|$)/.test(script)) {
    problems.push('missing --test-force-exit');
  }
  return problems;
}

test('the real test script has a timeout and force exit', () => {
  const pkg = JSON.parse(fs.readFileSync(new URL('../../package.json', import.meta.url), 'utf8'));
  const script: string = pkg.scripts.test;
  assert.deepEqual(
    checkTestScript(script),
    [],
    `package.json scripts.test lacks a per-test timeout <= 60000 or --test-force-exit: ${script}`,
  );
});

test('checkTestScript reports a missing timeout', () => {
  assert.deepEqual(checkTestScript('node --test --test-force-exit a/'), ['missing --test-timeout']);
});

test('checkTestScript reports a timeout above 60000', () => {
  assert.deepEqual(checkTestScript('node --test --test-timeout=60001 --test-force-exit a/'), [
    'test-timeout above 60000',
  ]);
});

test('checkTestScript reports a zero timeout', () => {
  assert.deepEqual(checkTestScript('node --test --test-timeout=0 --test-force-exit a/'), [
    'test-timeout above 60000',
  ]);
});

test('checkTestScript reports a missing force exit', () => {
  assert.deepEqual(checkTestScript('node --test --test-timeout=60000 a/'), ['missing --test-force-exit']);
});

test('checkTestScript accepts a valid script', () => {
  assert.deepEqual(checkTestScript('node --test --test-timeout 5000 --test-force-exit a/'), []);
});
