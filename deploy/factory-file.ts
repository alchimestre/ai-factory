import { readdirSync, readFileSync, realpathSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { parse } from 'yaml';
import { type Extension, loadExtension, promptsWith } from './extensions.ts';
import type { FactoryConfig } from './roles.ts';

const PROMPT_DIR = new URL('../agent/prompts/', import.meta.url);

export type LoadedFactory = {
  config: FactoryConfig;
  // The directory holding the factory file, which relative extension paths resolve from.
  dir: string;
  // Loads the extensions the factory file lists; commands that do not need them never call it.
  loadExtensions: () => Extension[];
  // The agent prompts with each extension's additions appended.
  prompts: (extensions: Extension[]) => Record<string, string>;
};

// Reads, parses and validates a factory file for every deployment target; throws an Error stating the problem.
// The quota block and the extensions are left to the callers that need them.
export function loadFactory(file: string): LoadedFactory {
  const config = parse(readFileSync(file, 'utf8')) as FactoryConfig | null;
  if (typeof config !== 'object' || config === null || Array.isArray(config)) throw new Error(`${file} must hold a mapping of factory settings`);
  if (Object.hasOwn(config, 'git')) throw new Error('factory key `git` was removed: the bare git host is the only git host');
  for (const [provider, key] of Object.entries(config.providerKeys ?? {})) {
    if (typeof key !== 'string' || !key) throw new Error(`providerKeys.${provider} must name a non-empty environment variable`);
  }
  const dir = dirname(realpathSync(file));
  return {
    config,
    dir,
    loadExtensions: () => (config.extensions ?? []).map((extension) => loadExtension(resolve(dir, extension))),
    prompts: (extensions) => {
      const files = readdirSync(PROMPT_DIR).filter((name) => name.endsWith('.md'));
      const base = Object.fromEntries(files.map((name) => [name, readFileSync(new URL(name, PROMPT_DIR), 'utf8')]));
      return promptsWith(base, extensions);
    },
  };
}
