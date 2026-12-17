import assert from 'node:assert/strict';
import { accessSync, chmodSync, constants, copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { test } from 'node:test';
import { baseEnv, deployDir, has, repoRoot, run, script } from './helpers.ts';

function findBash(): string | undefined {
  for (const dir of (process.env.PATH ?? '').split(delimiter)) {
    const candidate = join(dir, 'bash');
    try {
      accessSync(candidate, constants.X_OK);
      return candidate;
    } catch {
      // not in this directory
    }
  }
  return undefined;
}

const bash = findBash();

test('up.sh runs a non-executable git-setup.sh through bash', { skip: bash && has('bash') ? false : 'bash is missing' }, async () => {
  assert.ok(bash);
  const root = mkdtempSync(join(tmpdir(), 'up-bash-'));
  try {
    const bin = join(root, 'bin');
    const deploy = join(root, 'deploy');
    mkdirSync(bin);
    mkdirSync(deploy);
    const marker = join(root, 'marker');
    script(join(bin, 'kubectl'), 'exit 0');
    copyFileSync(join(deployDir, 'up.sh'), join(deploy, 'up.sh'));
    writeFileSync(join(deploy, 'factory.ts'), '');
    const stub = join(deploy, 'git-setup.sh');
    writeFileSync(stub, `echo "ran $*" > ${marker}\n`);
    chmodSync(stub, 0o644);
    assert.equal(statSync(stub).mode & 0o111, 0);
    const config = join(root, 'factory.yaml');
    writeFileSync(config, 'name: demo\ngit: bare\n');
    writeFileSync(join(root, '.env'), 'A=b\n');
    const r = await run(bash, [join(deploy, 'up.sh'), config, join(root, '.env')], baseEnv(bin), repoRoot);
    assert.equal(r.code, 0, r.stderr);
    assert.equal(readFileSync(marker, 'utf8').trim(), 'ran demo', r.stderr);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
