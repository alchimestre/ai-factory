import { sandboxEnvironment, type SandboxSettings } from './extensions.ts';
import { LAUNCHER_CALLER, SANDBOX_OBSERVER } from './roles.ts';

// What the local launcher process needs beyond the common agent environment.
export function localLauncherEnvironment(factoryName: string, codeRepoDir: string, sandbox: SandboxSettings): Record<string, string> {
  return {
    FACTORY_NAME: factoryName,
    ORCHESTRATOR: LAUNCHER_CALLER,
    OBSERVERS: SANDBOX_OBSERVER,
    CODE_REPO_DIR: codeRepoDir,
    ...sandboxEnvironment(sandbox),
  };
}
