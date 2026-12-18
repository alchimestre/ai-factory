import type { Gates, SharedGates, LanguageGates, PushCheck, PushContext, Wording } from '../../../agent/gates.ts';

// Injected by the extension loader: deploys copy this file away from agent/, so importing the runner by relative path breaks.
let runGates: SharedGates['runGates'];
export function useShared(shared: SharedGates): void {
  runGates = shared.runGates;
}

const ENTRY_FILE = 'server.js';
const MANIFEST = 'package.json';
const START_COMMAND = /\b(?:npm|yarn|pnpm|bun)\s+start\b|\bnode\s+\S+\.(?:m?js|ts)\b/i;
const GUTTED_TEST_SCRIPT = /^\s*(exit\s+0|true|echo\b|:)/;

type Manifest = { scripts?: Record<string, unknown>; dependencies?: Record<string, string>; devDependencies?: Record<string, string> };

const language: LanguageGates = {
  startPattern: START_COMMAND,
  entryFile: ENTRY_FILE,
  manifest: MANIFEST,
  parseManifest: (text) => {
    const manifest = JSON.parse(text) as Manifest | null;
    return new Map(Object.entries({ ...manifest?.dependencies, ...manifest?.devDependencies }));
  },
};

const wording: Wording = {
  changed: (name, before, after) => `the version of an existing dependency changed: ${name} (${before} on integration, ${after} here); restore it in ${MANIFEST}`,
};

export const gates: Gates = {
  skeletonFile,
  brief: (brief) => runGates(language, { brief }, wording).problems[0],
  push,
};

// The shared files the planner prompt describes: server.js listens on the factory port, package.json has a test script and no start script.
function skeletonFile(path: string, content: string): string | undefined {
  const shared = runGates(language, { file: { path, content } }, wording).problems[0];
  if (shared || path !== MANIFEST) return shared;
  let manifest: Manifest;
  try {
    manifest = JSON.parse(content) as Manifest;
  } catch {
    return 'package.json is not valid JSON';
  }
  const scripts = manifest?.scripts ?? {};
  if (typeof scripts.test !== 'string' || scripts.test.trim() === '') return 'package.json needs a scripts.test that discovers every feature\'s tests';
  if ('start' in scripts) return 'package.json must not have a scripts.start';
  return undefined;
}

// The shared dependency rule, plus a refused changed or gutted test script.
async function push({ show, base, integration }: PushContext): Promise<PushCheck> {
  const staged = await show(`:${MANIFEST}`);
  const outcome = runGates(language, { manifests: { head: staged, base: await show(`${integration}:${MANIFEST}`) } }, wording);
  return { ...outcome, problems: [...scriptProblems(staged, await show(`${base}:${MANIFEST}`)), ...outcome.problems] };
}

// A manifest that does not parse is reported by the shared rule; it has no test script to check here.
function scriptProblems(staged: string | undefined, baseText: string | undefined): string[] {
  const scriptOf = (text: string | undefined): unknown => {
    try {
      return text === undefined ? undefined : (JSON.parse(text) as Manifest | null)?.scripts?.test;
    } catch {
      return undefined;
    }
  };
  const problems: string[] = [];
  const baseScript = scriptOf(baseText);
  const script = scriptOf(staged);
  if (typeof baseScript === 'string' && script !== baseScript) problems.push('scripts.test in package.json changed; restore it and add tests instead');
  if (typeof script === 'string' && GUTTED_TEST_SCRIPT.test(script)) problems.push('scripts.test in package.json runs no tests');
  return problems;
}
