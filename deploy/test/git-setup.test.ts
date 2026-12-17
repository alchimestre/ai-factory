import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { test } from 'node:test';
import { CODE_HOOK, SCENARIOS_HOOK } from '../hooks.ts';

const deployDir = join(import.meta.dirname, '..');
const repoRoot = join(deployDir, '..');
const has = (tool: string): boolean => spawnSync('sh', ['-c', `command -v ${tool}`]).status === 0;

interface Result {
  code: number | null;
  stdout: string;
  stderr: string;
}

function run(cmd: string, args: string[], env: Record<string, string>, cwd: string): Promise<Result> {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { env, cwd, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d: Buffer) => (stdout += d));
    child.stderr.on('data', (d: Buffer) => (stderr += d));
    child.on('error', reject);
    child.on('close', (code) => resolve({ code, stdout, stderr }));
  });
}

function script(path: string, body: string): void {
  writeFileSync(path, `#!/bin/sh\n${body}\n`);
  chmodSync(path, 0o755);
}

function baseEnv(bin: string): Record<string, string> {
  return { PATH: `${bin}${delimiter}${process.env.PATH ?? ''}`, HOME: process.env.HOME ?? tmpdir() };
}

const skipBash = has('bash') ? false : 'bash is missing';
const skipBashGit = has('bash') && has('git') ? false : 'bash or git is missing';

test('git-setup.sh without a namespace prints usage and fails', { skip: skipBash }, async () => {
  const r = await run('bash', [join(deployDir, 'git-setup.sh')], baseEnv(tmpdir()), repoRoot);
  assert.notEqual(r.code, 0);
  assert.match(r.stderr, /Usage/);
});

test('git-setup.sh creates both bare repositories with hooks and is idempotent', { skip: skipBashGit }, async () => {
  const root = mkdtempSync(join(tmpdir(), 'git-setup-'));
  try {
    const bin = join(root, 'bin');
    mkdirSync(bin);
    script(join(bin, 'kubectl'), 'while [ "$1" != "--" ]; do shift; done\nshift\nexec "$@"');
    const data = join(root, 'data');
    const env = { ...baseEnv(bin), GIT_DATA: data };
    const mains: string[] = [];
    const hooks: string[] = [];
    for (let i = 0; i < 2; i++) {
      const r = await run('bash', [join(deployDir, 'git-setup.sh'), 'ns'], env, repoRoot);
      assert.equal(r.code, 0, r.stderr);
      for (const [repo, hook] of [['code', CODE_HOOK], ['scenarios', SCENARIOS_HOOK]] as const) {
        const dir = join(data, 'factory', `${repo}.git`);
        assert.equal(existsSync(join(dir, 'HEAD')), true);
        const bare = await run('git', ['-C', dir, 'rev-parse', '--is-bare-repository'], env, repoRoot);
        assert.equal(bare.stdout.trim(), 'true');
        const main = await run('git', ['-C', dir, 'rev-parse', 'refs/heads/main'], env, repoRoot);
        assert.equal(main.code, 0, main.stderr);
        mains.push(main.stdout.trim());
        const content = readFileSync(join(dir, 'hooks', 'update'), 'utf8');
        assert.equal(content, hook);
        hooks.push(content);
      }
    }
    assert.equal(mains[0], mains[2]);
    assert.equal(mains[1], mains[3]);
    assert.deepEqual(hooks.slice(0, 2), hooks.slice(2));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

async function upCalls(gitLine: string): Promise<string> {
  const root = mkdtempSync(join(tmpdir(), 'up-'));
  try {
    const bin = join(root, 'bin');
    const deploy = join(root, 'deploy');
    mkdirSync(bin);
    mkdirSync(deploy);
    const log = join(root, 'calls.log');
    script(join(bin, 'kubectl'), 'exit 0');
    copyFileSync(join(deployDir, 'up.sh'), join(deploy, 'up.sh'));
    chmodSync(join(deploy, 'up.sh'), 0o755);
    writeFileSync(join(deploy, 'factory.ts'), '');
    script(join(deploy, 'git-setup.sh'), `echo "git-setup $*" >> ${log}`);
    script(join(deploy, 'forgejo-setup.sh'), `echo "forgejo-setup $*" >> ${log}`);
    const config = join(root, 'factory.yaml');
    writeFileSync(config, `name: demo\n${gitLine}`);
    writeFileSync(join(root, '.env'), 'A=b\n');
    const r = await run('bash', [join(deploy, 'up.sh'), config, join(root, '.env')], baseEnv(bin), repoRoot);
    assert.equal(r.code, 0, r.stderr);
    return readFileSync(log, 'utf8').trim();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

test('up.sh runs git-setup.sh for git: bare', { skip: skipBash }, async () => {
  assert.equal(await upCalls('git: bare\n'), 'git-setup demo');
});

test('up.sh runs forgejo-setup.sh when git is forgejo', { skip: skipBash }, async () => {
  assert.equal(await upCalls('git: forgejo\n'), 'forgejo-setup demo');
});

test('up.sh runs forgejo-setup.sh when git is absent', { skip: skipBash }, async () => {
  assert.equal(await upCalls(''), 'forgejo-setup demo');
});
