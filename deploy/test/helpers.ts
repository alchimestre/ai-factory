import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { chmodSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { test } from 'node:test';

export const deployDir = join(import.meta.dirname, '..');
export const repoRoot = join(deployDir, '..');
export const has = (tool: string): boolean => spawnSync('sh', ['-c', `command -v ${tool}`]).status === 0;

export interface Result {
  code: number | null;
  stdout: string;
  stderr: string;
}

export function run(cmd: string, args: string[], env: Record<string, string>, cwd: string): Promise<Result> {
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

export function script(path: string, body: string): void {
  writeFileSync(path, `#!/bin/sh\n${body}\n`);
  chmodSync(path, 0o755);
}

export function baseEnv(bin: string): Record<string, string> {
  return { PATH: `${bin}${delimiter}${process.env.PATH ?? ''}`, HOME: process.env.HOME ?? tmpdir() };
}

test('baseEnv puts the stub dir before the real PATH', () => {
  assert.equal(baseEnv('/stub').PATH, `/stub${delimiter}${process.env.PATH ?? ''}`);
});

test('script writes an executable shell script', () => {
  const dir = mkdtempSync(join(tmpdir(), 'helpers-'));
  try {
    const path = join(dir, 's');
    script(path, 'exit 0');
    assert.equal(readFileSync(path, 'utf8'), '#!/bin/sh\nexit 0\n');
    assert.equal(statSync(path).mode & 0o111, 0o111);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
