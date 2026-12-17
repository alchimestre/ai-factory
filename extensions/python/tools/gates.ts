import type { Gates, PushCheck, PushContext } from '../../../agent/gates.ts';

const FACTORY_PORT = '8080';
const ENTRY_FILE = 'app.py';
const MANIFEST = 'requirements.txt';
const START_COMMAND = /\bpython\s+app\.py\b|\bpython3\s+\S+\.py\b|\.venv\/bin\/python\b|\buvicorn\b|\bgunicorn\b|\bflask\s+run\b/i;
const PINNED = /^([A-Za-z0-9][A-Za-z0-9._-]*)(?:\[[^\]]*\])?\s*==\s*([^\s;=<>!~,]+)\s*(?:;[^#]*)?$/;
const NAME_START = /^[A-Za-z0-9]/;
const SEPARATORS = /[-_.]+/g;

type Requirement = { name: string; version: string };
type Manifest = { pinned: Map<string, Requirement>; unpinned: string[] };

export const gates: Gates = {
  skeletonFile,
  brief: (brief) => {
    const startCommand = brief.match(START_COMMAND);
    return startCommand ? `The brief names the start command "${startCommand[0]}": the factory starts the app; remove it.` : undefined;
  },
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
  if (path === ENTRY_FILE && !content.includes(FACTORY_PORT)) return `${ENTRY_FILE} must listen on port ${FACTORY_PORT}`;
  if (path !== MANIFEST) return undefined;
  const line = parse(content).unpinned[0];
  return line === undefined ? undefined : `${MANIFEST} line "${line}" is not pinned; write it as name==version`;
}

async function read(show: PushContext['show'], spec: string): Promise<Manifest | undefined> {
  const text = await show(spec);
  return text === undefined ? undefined : parse(text);
}

// Refuses a changed version of an existing requirement and an unpinned added line; notes the packages the branch adds.
async function push({ show, integration }: PushContext): Promise<PushCheck> {
  let mine: Manifest | undefined;
  let theirs: Manifest | undefined;
  try {
    mine = await read(show, `:${MANIFEST}`);
    theirs = await read(show, `${integration}:${MANIFEST}`);
  } catch {
    return { problems: [`${MANIFEST} cannot be read; restore it as a text file of name==version lines`], notes: [] };
  }
  const problems: string[] = [];
  const notes: string[] = [];
  const existing = theirs?.pinned ?? new Map<string, Requirement>();
  const known = new Set(theirs?.unpinned);
  for (const line of mine?.unpinned ?? []) {
    if (!NAME_START.test(line)) problems.push(`${MANIFEST} has a line that cannot be read: "${line}"; remove it or write name==version`);
    else if (!known.has(line)) problems.push(`${MANIFEST} line "${line}" is not pinned; write it as name==version`);
  }
  const added: string[] = [];
  const names: string[] = [];
  for (const [key, requirement] of mine?.pinned ?? []) {
    const other = existing.get(key);
    if (!other) {
      added.push(`${requirement.name}==${requirement.version}`);
      names.push(requirement.name);
    } else if (other.version !== requirement.version) {
      problems.push(`the version of ${requirement.name} changed (${other.version} on integration, ${requirement.version} here); restore ${other.name}==${other.version} in ${MANIFEST}`);
    }
  }
  if (added.length) notes.push(`Added dependencies: ${added.join(', ')}`);
  return { problems, notes, added: names };
}
