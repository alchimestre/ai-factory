import type { Gates, PushCheck, PushContext } from '../../../agent/gates.ts';

const FACTORY_PORT = '8080';
const ENTRY_FILE = 'main.go';
const MANIFEST = 'go.mod';
const START_COMMAND = /\bgo\s+run\b|\.\/\.factory-app\b|\bgo\s+build\s+-o\b/i;
const PACKAGE_MAIN = /^package\s+main\b/m;
const MODULE_LINE = /^module\s+\S+/m;
const GO_LINE = /^go\s+\d\S*/m;
const BLOCK_OPEN = /^(require|replace)\s*\($/;
const REQUIRE_FIELDS = 2;

type Manifest = { requires: Map<string, string>; replaces: Set<string> };

export const gates: Gates = {
  skeletonFile,
  brief: (brief) => {
    const startCommand = brief.match(START_COMMAND);
    return startCommand ? `The brief names the start command "${startCommand[0]}": the factory builds and starts the app; remove it.` : undefined;
  },
  push,
};

function skeletonFile(path: string, content: string): string | undefined {
  if (path === ENTRY_FILE) {
    if (!PACKAGE_MAIN.test(content)) return `${ENTRY_FILE} must declare package main`;
    if (!content.includes(FACTORY_PORT)) return `${ENTRY_FILE} must listen on port ${FACTORY_PORT}`;
  }
  if (path !== MANIFEST) return undefined;
  if (!MODULE_LINE.test(content)) return `${MANIFEST} needs a "module <path>" line`;
  if (!GO_LINE.test(content)) return `${MANIFEST} needs a "go <version>" line`;
  return undefined;
}

// Reads require and replace directives, single-line or in blocks; throws on text it cannot make sense of.
function parseManifest(text: string): Manifest {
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

async function read(show: PushContext['show'], spec: string): Promise<Manifest> {
  const text = await show(spec);
  return text === undefined ? { requires: new Map(), replaces: new Set() } : parseManifest(text);
}

// Refuses a changed version of an existing module and a new replace directive; notes the modules the branch adds.
async function push({ show, integration }: PushContext): Promise<PushCheck> {
  let mine: Manifest;
  let theirs: Manifest;
  try {
    mine = await read(show, `:${MANIFEST}`);
    theirs = await read(show, `${integration}:${MANIFEST}`);
  } catch (error) {
    return { problems: [`${MANIFEST} cannot be read: ${error instanceof Error ? error.message : String(error)}; fix it`], notes: [] };
  }
  const problems: string[] = [];
  for (const [path, version] of mine.requires) {
    const before = theirs.requires.get(path);
    if (before !== undefined && before !== version) problems.push(`the version of ${path} changed (${before} on integration, ${version} here); restore the integration version in ${MANIFEST}`);
  }
  for (const replace of mine.replaces) {
    if (!theirs.replaces.has(replace)) problems.push(`${MANIFEST} adds a replace directive "${replace}"; remove it`);
  }
  const addedRequires = [...mine.requires].filter(([path]) => !theirs.requires.has(path));
  const added = addedRequires.map(([path, version]) => `${path}@${version}`);
  return { problems, notes: added.length ? [`Added dependencies: ${added.join(', ')}`] : [], added: addedRequires.map(([path]) => path) };
}
