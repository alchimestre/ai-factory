// A project's overrides of the factory's sandbox settings: projects/<project>/sandbox.json, copied for the launcher to .factory/<name>/project-sandbox.json while a run lasts.
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

const OVERRIDE_KEYS = ['buildImage', 'buildCommand', 'mutationCommand', 'runCommand'] as const;
type ProjectSandbox = { buildImage?: string; buildCommand?: string; mutationCommand?: string; runCommand?: string };

// `label` names the file in errors; it must contain "sandbox.json".
export function parseProjectSandbox(text: string, label = 'sandbox.json'): ProjectSandbox {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch (error) {
    throw new Error(`${label} is not valid JSON: ${(error as Error).message}`);
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new Error(`${label} must hold a JSON object`);
  for (const [key, entry] of Object.entries(value)) {
    if (!(OVERRIDE_KEYS as readonly string[]).includes(key)) throw new Error(`${label} has an unknown key "${key}"; allowed: ${OVERRIDE_KEYS.join(', ')}`);
    if (typeof entry !== 'string') throw new Error(`${label} key "${key}" must be a string`);
  }
  return value as ProjectSandbox;
}

// Undefined when the project has no sandbox.json.
export function readProjectSandbox(file: string): ProjectSandbox | undefined {
  if (!existsSync(file)) return undefined;
  let text: string;
  try {
    text = readFileSync(file, 'utf8');
  } catch (error) {
    throw new Error(`cannot read sandbox.json at ${file}: ${(error as Error).message}`);
  }
  return parseProjectSandbox(text);
}

// With overrides, writes them; without, removes what an earlier run left.
export function writeOverrides(file: string, overrides: ProjectSandbox | undefined): void {
  if (!overrides) return removeOverrides(file);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify(overrides));
}

// A missing file is fine; rmSync with force ignores ENOENT only.
export function removeOverrides(file: string): void {
  rmSync(file, { force: true });
}

// Validates sandboxFile before anything else, keeps the overrides file in place while work runs, and removes it after.
// A failed removal never replaces an error work threw.
export async function withProjectSandbox<T>(sandboxFile: string, overridesFile: string, work: () => Promise<T>): Promise<T> {
  const overrides = readProjectSandbox(sandboxFile);
  let result: T;
  try {
    writeOverrides(overridesFile, overrides);
    result = await work();
  } catch (error) {
    try {
      removeOverrides(overridesFile);
    } catch {
      // The run's own error is the one to report.
    }
    throw error;
  }
  removeOverrides(overridesFile);
  return result;
}

// The launcher's read: absent means no overrides; an unparsable file is an error.
export function loadOverrides(file: string): ProjectSandbox {
  if (!existsSync(file)) return {};
  let text: string;
  try {
    text = readFileSync(file, 'utf8');
  } catch (error) {
    throw new Error(`cannot read project-sandbox.json at ${file}: ${(error as Error).message}`);
  }
  return parseProjectSandbox(text, 'project-sandbox.json');
}

export function mergeOverrides<T extends ProjectSandbox>(base: T, overrides: ProjectSandbox): T {
  return { ...base, ...overrides };
}
