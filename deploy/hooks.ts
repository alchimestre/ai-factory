import { chmodSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const EXECUTABLE = 0o755;
// git runs the update hook with the pushing agent's environment, so POD_NAME names the pusher.
export const CODE_HOOK = `#!/bin/sh
case "\${POD_NAME:-}" in
  '') exit 0 ;;
  coder-*) case "$1" in "refs/heads/agents/$POD_NAME/"*) exit 0 ;; esac ;;
  integrator-*) case "$1" in refs/heads/integration|refs/candidates/*) exit 0 ;; esac ;;
esac
echo "$POD_NAME may not update $1" >&2
exit 1
`;
export const SCENARIOS_HOOK = `#!/bin/sh
[ -z "\${POD_NAME:-}" ] && exit 0
echo "$POD_NAME may not update $1" >&2
exit 1
`;

export function installHook(bareDir: string, hook: string): void {
  writeFileSync(join(bareDir, 'hooks', 'update'), hook);
  chmodSync(join(bareDir, 'hooks', 'update'), EXECUTABLE);
}
