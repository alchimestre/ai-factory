import type { Gates, SharedGates, LanguageGates, PushCheck, PushContext, Wording } from '../../../agent/gates.ts';

// Injected by the extension loader: deploys copy this file away from agent/, so importing the runner by relative path breaks.
let runGates: SharedGates['runGates'];
export function useShared(shared: SharedGates): void {
  runGates = shared.runGates;
}

const ENTRY_FILE = 'app.py';
const MANIFEST = 'requirements.txt';
const START_COMMAND = /\bpython\s+app\.py\b|\bpython3\s+\S+\.py\b|\.venv\/bin\/python\b|\buvicorn\b|\bgunicorn\b|\bflask\s+run\b/i;
const PINNED = /^([A-Za-z0-9][A-Za-z0-9._-]*)(?:\[[^\]]*\])?\s*==\s*([^\s;=<>!~,]+)\s*(?:;[^#]*)?$/;
const NAME_START = /^[A-Za-z0-9]/;
const SEPARATORS = /[-_.]+/g;

type Requirement = { name: string; version: string };
type Manifest = { pinned: Map<string, Requirement>; unpinned: string[] };

const language: LanguageGates = {
  startPattern: START_COMMAND,
  entryFile: ENTRY_FILE,
  manifest: MANIFEST,
  parseManifest: (text) => new Map([...parse(text).pinned].map(([key, requirement]): [string, string] => [key, requirement.version])),
};

const wording: Wording = {
  changed: (name, before, after) => `${name} changed (${before} on integration, ${after} here); restore ${name}==${before} in ${MANIFEST}`,
  added: (name, version) => `${name}==${version}`,
};

export const gates: Gates = {
  skeletonFile,
  brief: (brief) => runGates(language, { brief }, wording).problems[0],
  push,
};

// pip allows " # comment" after a requirement; a bare "#" starts a comment line.
function requirementLines(content: string): string[] {
  return content
    .split(/\r?\n/)
    .map((line) => line.replace(/(^|\s)#.*$/, '').trim())
    .filter((line) => line !== '');
}

function normalize(name: string): string {
  return name.toLowerCase().replace(SEPARATORS, '-');
}

function parse(content: string): Manifest {
  const manifest: Manifest = { pinned: new Map(), unpinned: [] };
  for (const line of requirementLines(content)) {
    const match = line.match(PINNED);
    if (match) manifest.pinned.set(normalize(match[1]), { name: match[1], version: match[2] });
    else manifest.unpinned.push(line);
  }
  return manifest;
}

function skeletonFile(path: string, content: string): string | undefined {
  const shared = runGates(language, { file: { path, content } }, wording).problems[0];
  if (shared || path !== MANIFEST) return shared;
  const line = parse(content).unpinned[0];
  return line === undefined ? undefined : `${MANIFEST} line "${line}" is not pinned; write it as name==version`;
}

// The shared dependency rule, plus a refused unpinned line that the integration manifest did not already have.
async function push({ show, integration }: PushContext): Promise<PushCheck> {
  const head = await show(`:${MANIFEST}`);
  const base = await show(`${integration}:${MANIFEST}`);
  const outcome = runGates(language, { manifests: { head, base } }, wording);
  const known = new Set(base === undefined ? [] : parse(base).unpinned);
  const unpinned: string[] = [];
  for (const line of head === undefined ? [] : parse(head).unpinned) {
    if (!NAME_START.test(line)) unpinned.push(`${MANIFEST} has a line that cannot be read: "${line}"; remove it or write name==version`);
    else if (!known.has(line)) unpinned.push(`${MANIFEST} line "${line}" is not pinned; write it as name==version`);
  }
  return { ...outcome, problems: [...unpinned, ...outcome.problems] };
}
