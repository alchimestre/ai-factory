import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { observeLocal, testing } from '../server.ts';

function home(): string {
  const dir = mkdtempSync(join(tmpdir(), 'viewer-local-'));
  mkdirSync(join(dir, 'logs'));
  writeFileSync(join(dir, 'state.json'), JSON.stringify({ pids: { agent: process.pid }, ports: { agent: 1 } }));
  writeFileSync(join(dir, 'logs', 'agent.log'), 'hello line\n');
  return dir;
}

const original = testing.exec;

test('a succeeding docker ps gives the sandboxes parsed from container names', async () => {
  testing.exec = async () => ({ stdout: 'f1-abc-run running\nf1-abc-build exited\nf1-abc-work x\n' });
  try {
    await observeLocal('f1', home(), []);
  } finally {
    testing.exec = original;
  }
  assert.deepEqual(testing.factories.get('f1')?.sandboxes, [{ id: 'abc', phases: { run: 'running', build: 'exited' } }]);
});

test('a failing docker ps still reads the log lines and keeps the previous sandboxes', async () => {
  testing.exec = async () => ({ stdout: 'f2-abc-run running\n' });
  const dir = home();
  await observeLocal('f2', dir, []);
  testing.exec = async () => {
    throw new Error('docker missing');
  };
  writeFileSync(join(dir, 'logs', 'agent.log'), 'hello line\nsecond line\n');
  try {
    await assert.doesNotReject(observeLocal('f2', dir, []));
  } finally {
    testing.exec = original;
  }
  assert.deepEqual(testing.factories.get('f2')?.sandboxes, [{ id: 'abc', phases: { run: 'running' } }]);
  assert.ok(testing.recentLines.get('f2/agent')?.includes('second line'));
});
