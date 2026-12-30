import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { Readable } from 'node:stream';
import { spawnSync, type spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SCRIPT, NPM_CACHE, parseInspections, inspectionStatus, TOTAL_DEADLINE_MS, browserCommand, browserEnv, BUDGET_EXIT_CODE, InspectionTimeout, MAX_OUTPUT_BYTES, parsePaths, readCapped, OutputTooLarge } from '../inspection.ts';

import { HTTP_NOT_SERVING, notServingMessage } from '../sandbox.ts';

Object.assign(process.env, {
  FACTORY_NAME: 't',
  ORCHESTRATOR: 'orchestrator',
  OBSERVERS: 'obs',
  CODE_REPO_DIR: '/nonexistent',
  FETCH_IMAGE: 'fetch',
  BUILD_IMAGE: 'build',
  BUILD_COMMAND: 'true',
  RUN_COMMAND: 'true',
  SANDBOX_ENV: JSON.stringify({ npm_config_cache: '/build-cache/npm' }),
});
const { inspect, runBrowser, browserArgs, sandboxArgs } = (await import('../docker.ts')).testing;

test('the browser arguments carry every sandboxArgs element in order, plus HOME=/tmp', () => {
  const args = browserArgs('c', 'container:x-run', [], 'img');
  const base = sandboxArgs('c');
  const start = args.indexOf(base[0]);
  assert.deepEqual(args.slice(start, start + base.length), base);
  assert.ok(args.includes('--cap-drop') && args.includes('--user'));
  const home = args.indexOf('-e');
  assert.equal(args[home + 1], 'HOME=/tmp');
});

test('the browser arguments join exactly one network, the sandbox\'s', () => {
  const args = browserArgs('c', 'container:x-run', [], 'img');
  assert.equal(args.filter((arg) => arg === '--network' || arg.startsWith('--network=') || arg === '--net').length, 1);
  assert.equal(args[args.indexOf('--network') + 1], 'container:x-run');
  assert.ok(!args.includes('host'));
});

const MIXED_LOG = `npm info\nadded 3 packages in 2s\n\n{"inspections":[{"path":"/"}]}\nnpm warn something\n`;

test('parseInspections reads the result line out of a log with npm lines before it and a warning after it', () => {
  assert.deepEqual(parseInspections(MIXED_LOG), { inspections: [{ path: '/' }] });
});

test('parseInspections still reads plain JSON', () => {
  assert.deepEqual(parseInspections(JSON.stringify(BODY)), BODY);
});

test('parseInspections takes the last result line', () => {
  assert.deepEqual(parseInspections('{"inspections":[1]}\n{"inspections":[2]}'), { inspections: [2] });
});

test('parseInspections throws when no line starts with the result', () => {
  assert.throws(() => parseInspections('added 3 packages\n {"inspections":[]}'), new Error('the browser returned no inspections'));
  assert.throws(() => parseInspections('{"inspections":1}'), new Error('the browser returned no inspections'));
});

test('the browser script writes its JSON on a line of its own', () => {
  assert.ok(browserEnv('http://x', ['/']).INSPECT_SCRIPT.includes("'\\n' + JSON.stringify({ inspections }) + '\\n'"));
});

test('the browser arguments put the /tmp npm cache after the sandbox\'s value', () => {
  const env = Object.entries(browserEnv('http://x', ['/'])).flatMap(([key, value]) => ['--env', `${key}=${value}`]);
  const args = browserArgs('c', 'container:x-run', env, 'img');
  assert.ok(args.lastIndexOf(`npm_config_cache=${NPM_CACHE}`) > args.indexOf('npm_config_cache=/build-cache/npm'));
  assert.ok(args.indexOf('npm_config_cache=/build-cache/npm') >= 0);
});

const SANDBOX = { id: 'sb-1', sha: 'a'.repeat(40), observer: 'obs', expiresAt: 0, run: 'ready' as const };
const BODY = { inspections: [{ path: '/', screenshot: 'AAAA', violations: [{ id: 'label', impact: null, help: 'h', nodes: 1 }] }] };

type Result = { code: number; output: string; stderr?: string };
function runner(browser: () => Promise<Result>) {
  const calls: string[][] = [];
  return {
    calls,
    run: async (args: string[]) => {
      calls.push(args);
      return args[0] === 'rm' ? { code: 0, output: '' } : browser();
    },
  };
}
const removals = (calls: string[][]) => calls.filter((args) => args[0] === 'rm');

test('paths default to the root and must be up to 5 strings starting with a slash', () => {
  assert.deepEqual(parsePaths({}), ['/']);
  assert.deepEqual(parsePaths({ paths: ['/', '/settings'] }), ['/', '/settings']);
  for (const paths of ['x', ['/', 'settings'], [1], ['/a', '/b', '/c', '/d', '/e', '/f']]) assert.equal(typeof parsePaths({ paths }), 'string');
});

test('an inspection returns the browser\'s answer, with the container joined to the app and removed', async () => {
  const { calls, run } = runner(async () => ({ code: 0, output: JSON.stringify(BODY) }));
  const [status, body] = await inspect(SANDBOX, { paths: ['/'] }, run, 'img');
  assert.equal(status, 200);
  assert.deepEqual(body, BODY);
  assert.deepEqual(calls[0].slice(calls[0].indexOf('--network'), calls[0].indexOf('--network') + 2), ['--network', 'container:t-sb-1-run']);
  assert.ok(calls[0].includes('img'));
  assert.equal(removals(calls).length, 1);
});

test('a bad body answers 400 and starts no browser', async () => {
  const { calls, run } = runner(async () => ({ code: 0, output: '' }));
  const [status] = await inspect(SANDBOX, { paths: ['nope'] }, run, 'img');
  assert.equal(status, 400);
  assert.deepEqual(calls, []);
});

test('a failing browser answers 500 and its container is removed', async () => {
  const { calls, run } = runner(async () => ({ code: 1, output: '', stderr: 'chromium crashed' }));
  const [status, body] = await inspect(SANDBOX, {}, run, 'img');
  assert.equal(status, 500);
  assert.match((body as { error: string }).error, /chromium crashed/);
  assert.equal(removals(calls).length, 1);
});

test('inspectionStatus maps a timeout to 504 and an oversize result to 502, and nothing else', () => {
  assert.equal(inspectionStatus(new InspectionTimeout('slow')), 504);
  assert.equal(inspectionStatus(new OutputTooLarge()), 502);
  assert.equal(inspectionStatus(new Error('other')), undefined);
  assert.equal(TOTAL_DEADLINE_MS, 180_000);
});

test('a browser past the deadline answers 504 and its container is removed', async () => {
  const { calls, run } = runner(async () => { throw new InspectionTimeout('too slow'); });
  const [status, body] = await inspect(SANDBOX, {}, run, 'img');
  assert.equal(status, 504);
  assert.deepEqual(body, { error: 'too slow' });
  assert.equal(removals(calls).length, 1);
});

test('output that is not inspections answers 500 and the container is removed', async () => {
  const { calls, run } = runner(async () => ({ code: 0, output: 'not json' }));
  const [status] = await inspect(SANDBOX, {}, run, 'img');
  assert.equal(status, 500);
  assert.equal(removals(calls).length, 1);
});

test('the browser command installs only exact versions, before the script and its 60 s timer start', () => {
  const command = browserCommand('mcr.microsoft.com/playwright:v1.57.0-noble');
  const packages = [...command.matchAll(/\b(?:axe-core|playwright)(@\S*)?(?=\s)/g)];
  assert.ok(packages.length >= 2);
  for (const [, version] of packages) assert.match(version ?? '', /^@\d+\.\d+\.\d+$/);
  assert.match(command, /axe-core@\d+\.\d+\.\d+/);
  assert.ok(!command.includes('latest'));
  assert.ok(command.indexOf('npm install') < command.indexOf('node inspect.js'));
  const script = browserEnv('http://x', ['/']).INSPECT_SCRIPT;
  assert.match(script, /setTimeout\([\s\S]*60000\)/);
  assert.ok(!script.includes('npm'));
  assert.ok(browserCommand('no-version-image').includes('playwright@1.57.0'));
});

test('an inspection for an unknown sandbox id answers 404 and starts no browser', async () => {
  const { calls, run } = runner(async () => ({ code: 0, output: '' }));
  const [status] = await inspect(undefined, {}, run, 'img');
  assert.equal(status, 404);
  assert.deepEqual(calls, []);
});

test('a local sandbox whose app is not serving answers 409 with the text the Kubernetes path uses and starts no browser', async () => {
  const { calls, run } = runner(async () => ({ code: 0, output: '' }));
  const [status, body] = await inspect({ ...SANDBOX, run: 'failed' as const }, {}, run, 'img');
  assert.equal(status, HTTP_NOT_SERVING);
  assert.equal(status, 409);
  assert.deepEqual(body, { error: notServingMessage('sb-1') });
  assert.deepEqual(calls, []);
});

test('a browser whose budget script exits 124 answers 504', async () => {
  const { run } = runner(async () => ({ code: BUDGET_EXIT_CODE, output: '', stderr: 'inspection budget exceeded' }));
  const [status] = await inspect(SANDBOX, {}, run, 'img');
  assert.equal(status, 504);
});

test('a browser output past the cap answers 502 and the container is removed', async () => {
  const { calls, run } = runner(async () => { throw new OutputTooLarge(); });
  const [status, body] = await inspect(SANDBOX, {}, run, 'img');
  assert.equal(status, 502);
  assert.match((body as { error: string }).error, /exceeded/);
  assert.equal(removals(calls).length, 1);
});

test('runBrowser stops reading and kills docker once stdout passes the cap', async () => {
  const child = Object.assign(new EventEmitter(), { stdout: new Readable({ read() {} }), stderr: new Readable({ read() {} }), killed: '' });
  Object.assign(child, { kill: (signal: string) => { child.killed = signal; } });
  const result = runBrowser(['run'], 60_000, (() => child) as unknown as typeof spawn);
  child.stdout.push(Buffer.alloc(MAX_OUTPUT_BYTES));
  child.stdout.push(Buffer.alloc(1));
  await assert.rejects(result, OutputTooLarge);
  assert.equal(child.killed, 'SIGKILL');
});

test('readCapped rejects a stream larger than the cap without reading the rest', async () => {
  let produced = 0;
  const stream = new Readable({ read() { produced += 1; this.push(Buffer.alloc(1024)); } });
  await assert.rejects(readCapped(stream, 4096), OutputTooLarge);
  assert.ok(produced < 100);
  assert.equal(await readCapped(Readable.from([Buffer.from('ok')]), 4096), 'ok');
});

// Runs the real SCRIPT against stand-in playwright and axe-core modules; `statuses` maps each path to the status its page load answers.
function runScript(statuses: Record<string, number>) {
  const dir = mkdtempSync(join(tmpdir(), 'inspection-'));
  try {
    mkdirSync(join(dir, 'node_modules', 'playwright'), { recursive: true });
    mkdirSync(join(dir, 'node_modules', 'axe-core'), { recursive: true });
    writeFileSync(join(dir, 'node_modules', 'axe-core', 'axe.min.js'), '');
    writeFileSync(join(dir, 'node_modules', 'playwright', 'index.js'), `
const { appendFileSync } = require('node:fs');
const statuses = JSON.parse(process.env.STATUSES);
const log = (line) => appendFileSync(process.env.CALLS_LOG, line + '\\n');
let current = '';
const page = {
  goto: async (url) => { current = new URL(url).pathname; return { status: () => statuses[current] }; },
  screenshot: async () => { log('screenshot ' + current); return Buffer.from('png ' + current); },
  evaluate: async (arg) => {
    if (typeof arg === 'function') { log('axe ' + current); return { violations: [{ id: 'v-' + current, impact: null, help: 'h', nodes: [1, 2] }] }; }
  },
};
exports.chromium = { launch: async () => ({ newContext: async () => ({ newPage: async () => page }), close: async () => {} }) };
`);
    writeFileSync(join(dir, 'inspect.cjs'), SCRIPT);
    const calls = join(dir, 'calls.log');
    writeFileSync(calls, '');
    const env: Record<string, string> = { PATH: process.env.PATH ?? '', INSPECT_URL: 'http://app.test', INSPECT_PATHS: JSON.stringify(Object.keys(statuses)), STATUSES: JSON.stringify(statuses), CALLS_LOG: calls };
    const run = spawnSync(process.execPath, ['inspect.cjs'], { cwd: dir, env, encoding: 'utf8' });
    return { status: run.status, stdout: run.stdout, stderr: run.stderr, calls: readFileSync(calls, 'utf8').split('\n').filter(Boolean) };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test('the script skips a path answering 404 and inspects the one answering 200', () => {
  const run = runScript({ '/feedback': 404, '/': 200 });
  assert.equal(run.status, 0);
  const { inspections } = parseInspections(run.stdout);
  assert.deepEqual(inspections, [{ path: '/', screenshot: Buffer.from('png /').toString('base64'), violations: [{ id: 'v-/', impact: null, help: 'h', nodes: 2 }] }]);
  assert.ok(run.stderr.includes('skipped /feedback: the app answered 404\n'));
  assert.deepEqual(run.calls, ['screenshot /', 'axe /']);
});

test('the script inspects pages answering below 400 in the requested order, and skips exactly from 400', () => {
  const run = runScript({ '/b': 399, '/gone': 400, '/a': 200 });
  const { inspections } = parseInspections(run.stdout) as { inspections: Array<{ path: string }> };
  assert.deepEqual(inspections.map((item) => item.path), ['/b', '/a']);
  assert.ok(run.stderr.includes('skipped /gone: the app answered 400\n'));
  assert.ok(!run.calls.some((call) => call.endsWith('/gone')));
});

test('the script prints empty inspections and succeeds when every path answers an error', () => {
  const run = runScript({ '/x': 404, '/y': 500 });
  assert.equal(run.status, 0);
  assert.ok(run.stdout.split('\n').includes('{"inspections":[]}'));
  assert.deepEqual(run.calls, []);
});
