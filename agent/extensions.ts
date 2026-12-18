import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { Extension } from '@earendil-works/pi-durable';
import { registerGates, runGates, type Gates, type SharedGates } from './gates.ts';

export type ToolContext = { role: string; podName: string };
// A tool module: `export const roles = ['coder']` (omit for every role) and a default export returning a pi-durable extension,
// and/or `export const gates`, which every role registers whatever `roles` says.
type ToolModule = { roles?: string[]; default?: (context: ToolContext) => Extension; gates?: Gates; useShared?: (shared: SharedGates) => void };

// Deploy mounts each extension's tools/*.ts at <dir>/<extension>/; modules under the app resolve its node_modules.
export async function extensionTools(dir: string, context: ToolContext): Promise<{ file: string; extension: Extension }[]> {
  if (!existsSync(dir)) return [];
  // Not recursive: a ConfigMap mount also holds each file under ..data/ and a timestamped directory.
  const files = readdirSync(dir).sort().flatMap((name) => readdirSync(join(dir, name)).filter((file) => file.endsWith('.ts')).sort().map((file) => join(name, file)));
  const loaded: { file: string; extension: Extension }[] = [];
  for (const file of files) {
    // The module list is only known at runtime: whatever the factory's extensions mount.
    const module = (await import(pathToFileURL(join(dir, file)).href)) as ToolModule;
    module.useShared?.({ runGates });
    if (module.gates) registerGates(module.gates);
    else if (typeof module.default !== 'function') throw new Error(`extension tool ${file} has no default export function and no gates`);
    if (typeof module.default !== 'function' || (module.roles && !module.roles.includes(context.role))) continue;
    loaded.push({ file, extension: module.default(context) });
  }
  return loaded;
}
