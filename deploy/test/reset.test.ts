import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { clearConversationStores, resetAgentState } from '../reset.ts';

function layout(): string {
  const home = mkdtempSync(join(tmpdir(), 'reset-'));
  for (const dir of ['agents/integrator-0/integration', 'agents/coder-0/work', 'agents/coder-1/work', 'agents/judge-0/scenarios', 'agents/reviewer-0/review', 'code.git']) mkdirSync(join(home, dir), { recursive: true });
  for (const file of ['agents/integrator-0/integration/i.txt', 'agents/coder-0/work/a.txt', 'agents/coder-0/agent.sqlite', 'code.git/HEAD', 'state.json', '.env']) writeFileSync(join(home, file), 'x');
  return home;
}

test('reset removes every agent working copy', () => {
  const home = layout();
  resetAgentState(join(home, 'agents'));
  for (const emptied of ['integrator-0/integration', 'coder-0/work', 'coder-1/work', 'judge-0/scenarios', 'reviewer-0/review']) assert.deepEqual(readdirSync(join(home, 'agents', emptied)), [], emptied);
  rmSync(home, { recursive: true });
});

test('reset leaves the code repository, state, secrets and agent data alone', () => {
  const home = layout();
  resetAgentState(join(home, 'agents'));
  for (const kept of ['code.git/HEAD', 'state.json', '.env', 'agents/coder-0/agent.sqlite']) assert.ok(existsSync(join(home, kept)), kept);
  rmSync(home, { recursive: true });
});

test('reset succeeds when nothing exists, as on a first run', () => {
  const home = mkdtempSync(join(tmpdir(), 'reset-'));
  resetAgentState(join(home, 'agents'));
  rmSync(home, { recursive: true });
});

test('clearing conversation stores removes the store and its side files, even when some are absent', async () => {
  const home = layout();
  for (const file of ['agents/coder-0/agent.sqlite-wal', 'agents/coder-0/agent.sqlite-shm', 'agents/coder-1/agent.sqlite']) writeFileSync(join(home, file), 'x');
  await clearConversationStores(home);
  for (const pod of ['coder-0', 'coder-1', 'judge-0']) {
    for (const file of ['agent.sqlite', 'agent.sqlite-wal', 'agent.sqlite-shm']) assert.ok(!existsSync(join(home, 'agents', pod, file)), `${pod}/${file}`);
  }
  rmSync(home, { recursive: true });
});

test('clearing conversation stores keeps the code repository, work, state and secrets', async () => {
  const home = layout();
  await clearConversationStores(home);
  for (const kept of ['code.git/HEAD', 'state.json', '.env', 'agents/coder-0/work/a.txt', 'agents/integrator-0/integration/i.txt']) assert.ok(existsSync(join(home, kept)), kept);
  rmSync(home, { recursive: true });
});

test('clearing conversation stores succeeds when the home has no agents directory', async () => {
  const home = mkdtempSync(join(tmpdir(), 'reset-'));
  await clearConversationStores(home);
  rmSync(home, { recursive: true });
});
