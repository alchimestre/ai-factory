import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { resetAgentState } from './reset.ts';

function layout(): string {
  const home = mkdtempSync(join(tmpdir(), 'reset-'));
  for (const dir of ['agents/integrator-0/truthiness/.truthiness', 'agents/integrator-0/integration', 'agents/coder-0/work', 'agents/coder-1/work', 'agents/judge-0/scenarios', 'agents/reviewer-0/review', 'code.git']) mkdirSync(join(home, dir), { recursive: true });
  for (const file of ['agents/integrator-0/truthiness/.truthiness/n.json', 'agents/coder-0/work/a.txt', 'agents/coder-0/agent.sqlite', 'code.git/HEAD', 'state.json', '.env']) writeFileSync(join(home, file), 'x');
  return home;
}

test('reset removes notes and every agent working copy', () => {
  const home = layout();
  resetAgentState(join(home, 'agents'));
  for (const emptied of ['integrator-0/truthiness', 'integrator-0/integration', 'coder-0/work', 'coder-1/work', 'judge-0/scenarios', 'reviewer-0/review']) assert.deepEqual(readdirSync(join(home, 'agents', emptied)), [], emptied);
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
