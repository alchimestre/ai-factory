import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const BENCH = join(import.meta.dirname, '..');
const NS = 'fx';
const BARE_COMMAND = '["node","deploy/git-host.ts"]';
const FORGEJO_COMMAND = '["/usr/bin/entrypoint"]';
const available = ['bash', 'git', 'jq', 'base64'].every((tool) => spawnSync('bash', ['-c', `command -v ${tool}`]).status === 0);

const KUBECTL = `#!/usr/bin/env bash
echo "$*" >> "$STUB_LOG"
case "$*" in
  *"get statefulset forgejo"*)
    [ -n "\${STUB_FAIL:-}" ] && { echo "forgejo not found" >&2; exit 1; }
    printf '%s' "\${STUB_COMMAND:-}"; exit 0 ;;
  *"get statefulsets -o json"*) echo '{"items":[]}'; exit 0 ;;
  *"bundle create -"*) exit 1 ;;
  *"scenarios.bundle"*) cat > "$STUB_DIR/delivered.bundle"; exit 0 ;;
  *"exec -i operator-0"*) cat > /dev/null; echo '{"seconds":1,"usage":{},"plannerUsage":{},"state":"done","report":"r"}'; exit 0 ;;
  *"logs orchestrator-0"*) echo '{"event":"delivered","feature":"f-234567","delivered":true,"rounds":1}'; exit 0 ;;
esac
cat > /dev/null
exit 0
`;
const DATE = `#!/usr/bin/env bash
if [ "$1" = "+%s" ]; then echo 1234567; exit 0; fi
PATH="$ORIG_PATH" exec date "$@"
`;

let root: string;
let counter = 0;

before(() => {
  root = mkdtempSync(join(tmpdir(), 'git-host-bench-'));
  const bin = join(root, 'bin');
  mkdirSync(bin);
  const stubs: Record<string, string> = { kubectl: KUBECTL, date: DATE, openssl: '#!/bin/sh\necho pw\n', sleep: '#!/bin/sh\nexit 0\n' };
  for (const [name, body] of Object.entries(stubs)) {
    writeFileSync(join(bin, name), body);
    chmodSync(join(bin, name), 0o755);
  }
});
after(() => rmSync(root, { recursive: true, force: true }));

interface Outcome { code: number | null; stdout: string; stderr: string; log: string; dir: string }

function exec(command: string, args: string[], env: Record<string, string>, cwd?: string): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { env, cwd, stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk: Buffer) => { stdout += chunk; });
    child.stderr.on('data', (chunk: Buffer) => { stderr += chunk; });
    child.on('error', reject);
    child.on('close', (code) => resolve({ code, stdout, stderr }));
    child.stdin.end();
  });
}

function baseEnv(dir: string): Record<string, string> {
  return {
    PATH: `${join(root, 'bin')}:${process.env.PATH ?? ''}`,
    ORIG_PATH: process.env.PATH ?? '',
    HOME: process.env.HOME ?? dir,
    FACTORY: NS,
    STUB_LOG: join(dir, 'kubectl.log'),
    STUB_DIR: dir,
  };
}

async function runScript(script: string, args: string[], extra: Record<string, string>): Promise<Outcome> {
  const dir = join(root, `run-${counter++}`);
  mkdirSync(dir);
  writeFileSync(join(dir, 'kubectl.log'), '');
  const result = await exec('bash', [join(BENCH, script), ...args], { ...baseEnv(dir), ...extra }, dir);
  return { ...result, log: readFileSync(join(dir, 'kubectl.log'), 'utf8'), dir };
}

function scenarioFile(name: string, content: string): string {
  const dir = join(root, `files-${counter++}`);
  mkdirSync(dir);
  const file = join(dir, name);
  writeFileSync(file, content);
  return file;
}

function projectDir(): string {
  const dir = join(root, `project-${counter++}`);
  mkdirSync(join(dir, 'seed'), { recursive: true });
  mkdirSync(join(dir, 'scenarios', 's1'), { recursive: true });
  writeFileSync(join(dir, 'seed', 'a.txt'), 'seed\n');
  writeFileSync(join(dir, 'scenarios', 's1', 'x.json'), '{}');
  writeFileSync(join(dir, 'spec.md'), 'spec\n');
  return dir;
}

const withoutLookup = (log: string): string[] => log.split('\n').filter((line) => line !== '' && !line.includes('get statefulset forgejo'));
const AUTH = ['factory', 'pw'].join(':');
const POD = `-n ${NS} exec -i forgejo-0 -c forgejo --`;

describe('bench scripts with the git host', { skip: !available }, () => {
  test('push-scenarios delivers a bundle through kubectl exec on the bare host', { timeout: 25000 }, async () => {
    const file = scenarioFile('a.json', '{"a":1}');
    const out = await runScript('push-scenarios.sh', ['set1', file], { STUB_COMMAND: BARE_COMMAND });
    assert.equal(out.code, 0, out.stderr);
    assert.match(out.log, /exec -i forgejo-0 -c forgejo -- sh -c .*git -C \/data\/git\/factory\/scenarios\.git fetch/);
    assert.ok(!out.log.includes('/api/v1'));
    const clone = join(out.dir, 'clone');
    const cloned = await exec('git', ['clone', '-q', '-b', 'main', join(out.dir, 'delivered.bundle'), clone], { PATH: process.env.PATH ?? '' });
    assert.equal(cloned.code, 0, cloned.stderr);
    assert.equal(readFileSync(join(clone, 'set1', 'a.json'), 'utf8'), '{"a":1}');
  });

  test('push-scenarios keeps the Forgejo commands when the container runs Forgejo', { timeout: 25000 }, async () => {
    const file = scenarioFile('a.json', '{"a":1}');
    const out = await runScript('push-scenarios.sh', ['set1', file], { STUB_COMMAND: FORGEJO_COMMAND });
    assert.equal(out.code, 0, out.stderr);
    const url = 'http://127.0.0.1:3000/api/v1/repos/factory/scenarios/contents/set1/a.json';
    assert.deepEqual(withoutLookup(out.log), [
      `${POD} su-exec git forgejo admin user change-password --username factory --password pw --must-change-password=false`,
      `${POD} curl -s -u ${AUTH} ${url}?ref=main`,
      `${POD} curl -sf -u ${AUTH} -X POST -H Content-Type: application/json --data-binary @- ${url}`,
    ]);
  });

  test('push-scenarios takes the Forgejo path when the StatefulSet lookup fails', { timeout: 25000 }, async () => {
    const file = scenarioFile('a.json', '{}');
    const out = await runScript('push-scenarios.sh', ['set1', file], { STUB_FAIL: '1', STUB_COMMAND: BARE_COMMAND });
    assert.equal(out.code, 0, out.stderr);
    assert.match(out.stderr, /forgejo StatefulSet/);
    assert.ok(out.log.includes('/api/v1'));
    assert.ok(!out.log.includes('/data/git/factory'));
  });

  test('orchestrator resets the code repository with plain git on the bare host', { timeout: 25000 }, async () => {
    const results = join(root, `results-${counter++}.jsonl`);
    const out = await runScript('orchestrator.sh', ['toolbox', results, '1'], { STUB_COMMAND: BARE_COMMAND });
    assert.equal(out.code, 0, out.stderr);
    assert.match(out.log, /exec forgejo-0 -c forgejo -- git -C \/data\/git\/factory\/code\.git for-each-ref/);
    assert.match(out.log, /git -C \/data\/git\/factory\/code\.git update-ref refs\/heads\/main/);
    assert.ok(!out.log.includes('/api/v1'));
    assert.ok(!out.log.includes('su-exec'));
  });

  test('orchestrator deletes and recreates the repository through Forgejo as before', { timeout: 25000 }, async () => {
    const results = join(root, `results-${counter++}.jsonl`);
    const out = await runScript('orchestrator.sh', ['toolbox', results, '1'], { STUB_COMMAND: FORGEJO_COMMAND });
    assert.equal(out.code, 0, out.stderr);
    const lines = withoutLookup(out.log);
    const change = lines.indexOf(`${POD} su-exec git forgejo admin user change-password --username factory --password pw --must-change-password=false`);
    const del = lines.indexOf(`${POD} curl -sf -u ${AUTH} -X DELETE http://127.0.0.1:3000/api/v1/repos/factory/code`);
    assert.ok(change >= 0 && del > change, out.log);
    assert.ok(!out.log.includes('/data/git/factory'));
  });

  test('project seeds the bare code repository through kubectl exec', { timeout: 25000 }, async () => {
    const out = await runScript('project.sh', [projectDir()], { STUB_COMMAND: BARE_COMMAND });
    assert.equal(out.code, 0, out.stderr);
    assert.ok(out.log.includes(`${POD} sh -c cat > /tmp/seed.bundle && git -C /data/git/factory/code.git fetch -q --force /tmp/seed.bundle main:main && rm /tmp/seed.bundle`), out.log);
    assert.ok(out.log.includes(`${POD} git -C /data/git/factory/code.git update-ref -d refs/heads/integration`));
    assert.ok(!out.log.includes('/api/v1'));
    assert.ok(!out.log.includes('su-exec'));
  });

  test('project seeds the Forgejo repository as before', { timeout: 25000 }, async () => {
    const out = await runScript('project.sh', [projectDir()], { STUB_COMMAND: FORGEJO_COMMAND });
    assert.equal(out.code, 0, out.stderr);
    const bare = '/data/git/repositories/factory/code.git';
    assert.ok(out.log.includes(`${POD} su-exec git sh -c cat > /tmp/seed.bundle && git -C ${bare} fetch -q --force /tmp/seed.bundle main:main && rm /tmp/seed.bundle`), out.log);
    assert.ok(out.log.includes(`${POD} su-exec git git -C ${bare} update-ref -d refs/heads/integration`));
    assert.ok(!out.log.includes('/data/git/factory'));
  });
});
