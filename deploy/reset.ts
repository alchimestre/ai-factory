import { existsSync, mkdirSync, readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';

// Under each pod's DATA_DIR (<home>/agents/<pod>): coder work, integrator integration and truthiness notes,
// reviewer review, judge scenarios. Names match the WORK_DIR, NOTES_DIR and SCENARIO_DIR constants in agent/.
const AGENT_STATE = ['work', 'integration', 'truthiness', 'review', 'scenarios'];

// Removes an earlier project's notes and working copies; the pod directories themselves, the code repository,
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
