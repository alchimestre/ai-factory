import { existsSync, mkdirSync, readdirSync, rmSync } from 'node:fs';
import { readdir, rm } from 'node:fs/promises';
import { join } from 'node:path';

// Under each pod's DATA_DIR (<home>/agents/<pod>): coder work, integrator integration, reviewer review, judge scenarios.
// Names match the WORK_DIR and SCENARIO_DIR constants in agent/.
const AGENT_STATE = ['work', 'integration', 'review', 'scenarios'];

// Each agent's durable conversation store and its SQLite side files.
const CONVERSATION_STORE = ['agent.sqlite', 'agent.sqlite-wal', 'agent.sqlite-shm'];

// Removes an earlier project's working copies; the pod directories themselves, the code repository,
// configuration and secrets are left alone. Succeeds when agentsDir does not exist.
export function resetAgentState(agentsDir: string): void {
  if (!existsSync(agentsDir)) return;
  for (const pod of readdirSync(agentsDir, { withFileTypes: true }).filter((entry) => entry.isDirectory())) {
    for (const name of AGENT_STATE) {
      const dir = join(agentsDir, pod.name, name);
      if (!existsSync(dir)) continue;
      rmSync(dir, { recursive: true, force: true });
      // Agents run while `run` resets, and most create these directories only at startup.
      mkdirSync(dir);
    }
  }
}

// Removes every pod's conversation store so no agent resumes an earlier run. Only call while the factory is down.
// Nothing else under home is touched; missing files or directories are fine.
export async function clearConversationStores(home: string): Promise<void> {
  const agentsDir = join(home, 'agents');
  const pods = await readdir(agentsDir, { withFileTypes: true }).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return [];
    throw error;
  });
  for (const pod of pods.filter((entry) => entry.isDirectory())) {
    for (const file of CONVERSATION_STORE) await rm(join(agentsDir, pod.name, file), { force: true });
  }
}
