import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parse } from 'yaml';

const SHORT_TEST_TIMEOUT_MS = 500;
const CASE_DEADLINE_MS = 30000;
const KEEP_ALIVE_MS = 1000;

const extension = parse(readFileSync(new URL('../../extensions/node/extension.yaml', import.meta.url), 'utf8')) as { sandbox: { buildCommand: string } };
const buildCommand = extension.sandbox.buildCommand;

function runBuild(packageJson: object, testFile?: { name: string; body: string }): Promise<{ code: number | null; ms: number }> {
  const dir = mkdtempSync(join(tmpdir(), 'node-build-timeout-'));
  writeFileSync(join(dir, 'package.json'), JSON.stringify(packageJson));
  if (testFile) writeFileSync(join(dir, testFile.name), testFile.body);
  mkdirSync(join(dir, 'cache'));
  // the outer test runner marks its children; a nested `node --test` would otherwise run as a plain child and always exit 0
  const env: NodeJS.ProcessEnv = { ...process.env, NODE_TEST_TIMEOUT_MS: String(SHORT_TEST_TIMEOUT_MS), npm_config_cache: join(dir, 'cache') };
  delete env.NODE_TEST_CONTEXT;
  const started = Date.now();
  return new Promise((resolve, reject) => {
    const child = spawn('sh', ['-c', buildCommand], {
      cwd: dir,
      env,
      stdio: 'ignore',
    });
    child.on('error', reject);
    child.on('close', (code) => resolve({ code, ms: Date.now() - started }));
  }).finally(() => rmSync(dir, { recursive: true, force: true })) as Promise<{ code: number | null; ms: number }>;
}

const withTest = { name: 't', type: 'module', scripts: { test: 'node --test' } };

test('a test that never settles fails the build well before the case deadline', { timeout: CASE_DEADLINE_MS }, async () => {
  const { code, ms } = await runBuild(withTest, { name: 'hang.test.js', body: `import { test } from 'node:test';\ntest('hang', () => new Promise(() => { setInterval(() => {}, ${KEEP_ALIVE_MS}); }));\n` });
  assert.notEqual(code, 0);
  assert.ok(ms < CASE_DEADLINE_MS);
});

test('tests that settle build successfully', { timeout: CASE_DEADLINE_MS }, async () => {
  const { code } = await runBuild(withTest, { name: 'ok.test.js', body: "import { test } from 'node:test';\ntest('ok', () => {});\n" });
  assert.equal(code, 0);
});

test('a project without a test script builds successfully', { timeout: CASE_DEADLINE_MS }, async () => {
  const { code } = await runBuild({ name: 't', type: 'module' });
  assert.equal(code, 0);
});

test('the build command names the variable, its single default and the flags after --', () => {
  assert.equal(buildCommand.split('60000').length - 1, 1);
  assert.match(buildCommand, / -- .*--test-timeout=.*--test-force-exit/);
  assert.match(buildCommand, /NODE_TEST_TIMEOUT_MS/);
});
