import assert from 'node:assert/strict';
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { CODE_HOOK, SCENARIOS_HOOK } from '../hooks.ts';
import { baseEnv, deployDir, has, repoRoot, run, script } from './helpers.ts';

const skipBash = has('bash') ? false : 'bash is missing';
const skipBashGit = has('bash') && has('git') ? false : 'bash or git is missing';

const bashPath = has('bash') ? spawnSync('sh', ['-c', 'command -v bash'], { encoding: 'utf8' }).stdout.trim() : 'bash';

test('git-setup.sh without a namespace prints usage and fails', { skip: skipBash }, async () => {
  const r = await run('bash', [join(deployDir, 'git-setup.sh')], baseEnv(tmpdir()), repoRoot);
  assert.notEqual(r.code, 0);
  assert.match(r.stderr, /Usage/);
});

test('git-setup.sh ignores GIT_DATA, uses /data/git, creates both bare repositories with hooks and is idempotent', { skip: skipBashGit }, async () => {
  const root = mkdtempSync(join(tmpdir(), 'git-setup-'));
  try {
    const bin = join(root, 'bin');
    mkdirSync(bin);
    // The stub runs the remote command locally, redirecting /data/git to FAKE_DATA and logging every /data/git path it is given.
    script(
      join(bin, 'kubectl'),
      [
        'while [ "$1" != "--" ]; do shift; done',
        'shift',
        'n=$#; i=0',
        'while [ $i -lt $n ]; do',
        '  a=$1; shift',
        '  case $a in /data/git*) echo "$a" >> "$CALL_LOG"; a="$FAKE_DATA${a#/data/git}";; esac',
        '  set -- "$@" "$a"; i=$((i+1))',
        'done',
        'exec "$@"',
      ].join('\n'),
    );
    const data = join(root, 'data');
    const elsewhere = join(root, 'elsewhere');
    const callLog = join(root, 'calls.log');
    const env = { ...baseEnv(bin), GIT_DATA: elsewhere, FAKE_DATA: data, CALL_LOG: callLog };
    const mains: string[] = [];
    const hooks: string[] = [];
    for (let i = 0; i < 2; i++) {
      const r = await run(bashPath, [join(deployDir, 'git-setup.sh'), 'ns'], env, repoRoot);
      assert.equal(r.code, 0, r.stderr);
      assert.equal(existsSync(elsewhere), false, `GIT_DATA was honoured; stderr: ${r.stderr}`);
      const logged = readFileSync(callLog, 'utf8');
      assert.match(logged, /^\/data\/git\/factory\/code\.git$/m, r.stderr);
      assert.match(logged, /^\/data\/git\/factory\/scenarios\.git$/m, r.stderr);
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

async function upCalls(): Promise<string> {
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
    const config = join(root, 'factory.yaml');
    writeFileSync(config, 'name: demo\n');
    writeFileSync(join(root, '.env'), 'A=b\n');
    const r = await run('bash', [join(deploy, 'up.sh'), config, join(root, '.env')], baseEnv(bin), repoRoot);
    assert.equal(r.code, 0, r.stderr);
    return readFileSync(log, 'utf8').trim();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

test('up.sh always runs git-setup.sh', { skip: skipBash }, async () => {
  assert.equal(await upCalls(), 'git-setup demo');
  assert.doesNotMatch(readFileSync(join(deployDir, 'up.sh'), 'utf8'), /forgejo-setup/);
});

test('forgejo-setup.sh is gone', () => {
  assert.ok(!existsSync(join(deployDir, 'forgejo-setup.sh')));
});
