import type { Gates, SharedGates, LanguageGates, PushCheck, PushContext, Wording } from '../../../agent/gates.ts';

// Injected by the extension loader: deploys copy this file away from agent/, so importing the runner by relative path breaks.
let runGates: SharedGates['runGates'];
export function useShared(shared: SharedGates): void {
  runGates = shared.runGates;
}

const ENTRY_FILE = 'main.go';
const MANIFEST = 'go.mod';
const START_COMMAND = /\bgo\s+run\b|\.\/\.factory-app\b|\bgo\s+build\s+-o\b/i;
const PACKAGE_MAIN = /^package\s+main\b/m;
const MODULE_LINE = /^module\s+\S+/m;
const GO_LINE = /^go\s+\d\S*/m;
const BLOCK_OPEN = /^(require|replace)\s*\($/;
const REQUIRE_FIELDS = 2;

type Manifest = { requires: Map<string, string>; replaces: Set<string> };

const language: LanguageGates = {
  startPattern: START_COMMAND,
  entryFile: ENTRY_FILE,
  manifest: MANIFEST,
  parseManifest: (text) => {
    try {
      return parseText(text).requires;
    } catch (error) {
      throw new Error(`${MANIFEST} cannot be read: ${error instanceof Error ? error.message : String(error)}`);
    }
  },
};

const wording: Wording = {
  startAction: 'builds and starts',
  changed: (name, before, after) => `${name} changed (${before} on integration, ${after} here); restore the integration version in ${MANIFEST}`,
};

export const gates: Gates = {
  skeletonFile,
  brief: (brief) => runGates(language, { brief }, wording).problems[0],
  push,
};

function skeletonFile(path: string, content: string): string | undefined {
  if (path === ENTRY_FILE && !PACKAGE_MAIN.test(content)) return `${ENTRY_FILE} must declare package main`;
  const shared = runGates(language, { file: { path, content } }, wording).problems[0];
  if (shared || path !== MANIFEST) return shared;
  if (!MODULE_LINE.test(content)) return `${MANIFEST} needs a "module <path>" line`;
  if (!GO_LINE.test(content)) return `${MANIFEST} needs a "go <version>" line`;
  return undefined;
}

// Reads require and replace directives, single-line or in blocks; throws on text it cannot make sense of.
function parseText(text: string): Manifest {
  const requires = new Map<string, string>();
  const replaces = new Set<string>();
  let block: string | undefined;
  for (const raw of text.split('\n')) {
    const line = raw.replace(/\/\/.*$/, '').trim().replace(/\s+/g, ' ');
    if (line === '') continue;
    if (block) {
      if (line === ')') block = undefined;
      else record(block, line, requires, replaces);
      continue;
    }
    const open = line.match(BLOCK_OPEN);
    if (open) block = open[1];
    else if (line.startsWith('require ')) record('require', line.slice('require '.length), requires, replaces);
    else if (line.startsWith('replace ')) record('replace', line.slice('replace '.length), requires, replaces);
  }
  if (block) throw new Error(`unterminated ${block} block`);
  return { requires, replaces };
}

function record(kind: string, entry: string, requires: Map<string, string>, replaces: Set<string>): void {
  if (kind === 'replace') {
    if (!entry.includes('=>')) throw new Error(`bad replace "${entry}"`);
    replaces.add(entry);
    return;
  }
  const fields = entry.split(' ');
  if (kind !== 'require' || fields.length !== REQUIRE_FIELDS) throw new Error(`bad require "${entry}"`);
  requires.set(fields[0], fields[1]);
}

// The shared dependency rule, plus a refused new replace directive. A manifest that does not parse is reported by the shared rule.
async function push({ show, integration }: PushContext): Promise<PushCheck> {
  const head = await show(`:${MANIFEST}`);
  const base = await show(`${integration}:${MANIFEST}`);
  const outcome = runGates(language, { manifests: { head, base } }, wording);
  if (outcome.problems.some((problem) => problem.startsWith(`${MANIFEST} does not parse`))) return outcome;
  const known = base === undefined ? new Set<string>() : parseText(base).replaces;
  const replaces = head === undefined ? [] : [...parseText(head).replaces].filter((replace) => !known.has(replace));
  return { ...outcome, problems: [...outcome.problems, ...replaces.map((replace) => `${MANIFEST} adds a replace directive "${replace}"; remove it`)] };
}
