import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildContainerCommand } from '../sandbox.ts';

function run(build: string) {
  const dir = mkdtempSync(join(tmpdir(), 'bls-'));
  const log = join(dir, 'build.log');
  const term = join(dir, 'term');
  const cmd = buildContainerCommand(build, log, term, join(dir, 'status'));
  return new Promise<{ code: number | null; out: string; err: string; firstAt: number; endAt: number; log: string; term: string }>((resolve) => {
    const child = spawn('/bin/sh', ['-c', cmd]);
    let out = '', err = '', firstAt = 0;
    child.stdout.on('data', (d) => { if (!firstAt) firstAt = Date.now(); out += d; });
    child.stderr.on('data', (d) => { err += d; });
    child.on('close', (code) => resolve({ code, out, err, firstAt, endAt: Date.now(), log: readFileSync(log, 'utf8'), term: readFileSync(term, 'utf8') }));
  });
}

test('streams output before the build ends and keeps log and termination tail', async () => {
  const r = await run('echo first; sleep 2; echo last');
  assert.equal(r.code, 0, r.err);
  assert.ok(r.endAt - r.firstAt >= 1000, r.err);
  assert.equal(r.out, 'first\nlast\n');
  assert.equal(r.log, 'first\nlast\n');
  assert.match(r.term, /last/);
});

test('propagates the build exit status', async () => {
  const r = await run('echo oops; exit 3');
  assert.equal(r.code, 3, r.err);
  assert.equal(r.out, 'oops\n');
});
