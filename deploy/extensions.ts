import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parse, parseAllDocuments } from 'yaml';

export type SandboxSettings = {
  runtimeClass?: string;
  egress?: 'cilium' | 'open';
  fetchImage: string;
  buildImage: string;
  runImage?: string;
  browserImage?: string;
  buildCommand: string;
  mutationCommand?: string;
  runCommand: string;
  ttlSeconds: number;
  allowedHosts?: string[];
  env?: Record<string, string>;
  resources?: object;
  buildDeadlineSeconds?: number;
};
export type Extension = {
  name: string;
  sandbox: Partial<SandboxSettings>;
  prompts: Record<string, string>;
  manifests: string[];
  tools: Record<string, string>;
};
type Namespaces = { agents: string; sandboxes: string };

const EXTENSION_NAME = /^[a-z0-9]([a-z0-9-]{0,40}[a-z0-9])?$/;
const REQUIRED_SANDBOX_KEYS = ['fetchImage', 'buildImage', 'buildCommand', 'runCommand', 'ttlSeconds'] as const;

// An extension directory: extension.yaml (name, sandbox), prompts/<role>.md, manifests/*.yaml, tools/*.ts.
export function loadExtension(dir: string): Extension {
  const { name, sandbox } = (parse(readFileSync(join(dir, 'extension.yaml'), 'utf8')) ?? {}) as { name?: string; sandbox?: Partial<SandboxSettings> };
  if (!name || !EXTENSION_NAME.test(name)) throw new Error(`${dir}/extension.yaml needs a name of lowercase letters, digits and dashes`);
  return {
    name,
    sandbox: sandbox ?? {},
    prompts: filesIn(join(dir, 'prompts'), '.md'),
    manifests: Object.values(filesIn(join(dir, 'manifests'), '.yaml')),
    tools: filesIn(join(dir, 'tools'), '.ts'),
  };
}

// The launcher's environment variables for the sandbox settings, shared by every deployment target. Empty settings are left out.
export function sandboxEnvironment(sandbox: SandboxSettings): Record<string, string> {
  const json = (setting: object | undefined) => (setting && Object.keys(setting).length ? JSON.stringify(setting) : undefined);
  const settings: Record<string, string | undefined> = {
    TTL_SECONDS: String(sandbox.ttlSeconds),
    FETCH_IMAGE: sandbox.fetchImage,
    BUILD_IMAGE: sandbox.buildImage,
    RUN_IMAGE: sandbox.runImage,
    BROWSER_IMAGE: sandbox.browserImage,
    SANDBOX_ENV: json(sandbox.env),
    SANDBOX_RESOURCES: json(sandbox.resources),
    BUILD_DEADLINE_SECONDS: sandbox.buildDeadlineSeconds ? String(sandbox.buildDeadlineSeconds) : undefined,
    BUILD_COMMAND: sandbox.buildCommand,
    MUTATION_COMMAND: sandbox.mutationCommand,
    RUN_COMMAND: sandbox.runCommand,
  };
  return Object.fromEntries(Object.entries(settings).filter((entry): entry is [string, string] => Boolean(entry[1])));
}

// Extensions apply in the order listed, then the factory file's own sandbox, so the deployment has the last word on
// single values; env entries merge and allowed hosts add up.
export function mergeSandbox(own: Partial<SandboxSettings>, extensions: Extension[]): SandboxSettings {
  const layers = [...extensions.map((extension) => extension.sandbox), own];
  const merged = layers.reduce<Partial<SandboxSettings>>((sandbox, layer) => ({
    ...sandbox,
    ...layer,
    env: { ...sandbox.env, ...layer.env },
    allowedHosts: [...new Set([...(sandbox.allowedHosts ?? []), ...(layer.allowedHosts ?? [])])],
  }), {});
  const missing = REQUIRED_SANDBOX_KEYS.filter((key) => merged[key] === undefined);
  if (missing.length) throw new Error(`sandbox needs ${missing.join(', ')} from the factory file or an extension`);
  return merged as SandboxSettings;
}

// Each extension's prompts/<role>.md is appended to that role's prompt; a file for an unknown role is a typo.
export function promptsWith(base: Record<string, string>, extensions: Extension[]): Record<string, string> {
  const prompts = { ...base };
  for (const extension of extensions) {
    for (const [file, text] of Object.entries(extension.prompts)) {
      if (!(file in prompts)) throw new Error(`extension ${extension.name}: prompts/${file} names no role; roles: ${Object.keys(base).join(', ')}`);
      prompts[file] = `${prompts[file].trimEnd()}\n\n${text.trim()}\n`;
    }
  }
  return prompts;
}

export function extensionManifests(extensions: Extension[], namespaces: Namespaces): object[] {
  const texts = extensions.flatMap((extension) => extension.manifests);
  const substituted = texts.map((text) => text.replaceAll('${AGENTS_NAMESPACE}', namespaces.agents).replaceAll('${SANDBOX_NAMESPACE}', namespaces.sandboxes));
  return substituted.flatMap((text) => parseAllDocuments(text).map((document) => document.toJS() as object | null)).filter((manifest) => manifest !== null);
}

function filesIn(dir: string, suffix: string): Record<string, string> {
  if (!existsSync(dir)) return {};
  const files = readdirSync(dir).filter((file) => file.endsWith(suffix) && !file.endsWith(`.test${suffix}`)).sort();
  return Object.fromEntries(files.map((file) => [file, readFileSync(join(dir, file), 'utf8')]));
}
