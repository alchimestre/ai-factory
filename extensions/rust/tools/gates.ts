import type { Gates, PushCheck, PushContext } from '../../../agent/gates.ts';

const FACTORY_PORT = '8080';
const MAIN_FILE = 'src/main.rs';
const MANIFEST = 'Cargo.toml';
const START_COMMAND = /\bcargo\s+run\b|\btarget\/release\//i;
// [dependencies], [dev-dependencies], [build-dependencies], [workspace.dependencies], [target.<cfg>.dependencies]: one line per crate.
const DEPENDENCY_TABLE = /(^|\.)(dev-|build-)?dependencies$/;
// [dependencies.<crate>] and its variants: one crate, its keys one per line.
const CRATE_TABLE = /(^|\.)(dev-|build-)?dependencies\.([A-Za-z0-9_-]+)$/;
const SECTION_HEADER = /^\[\[?([^\[\]]*)\]\]?$/;
// `serde = …`, or a dotted key such as `serde.workspace = true`.
const ENTRY = /^([A-Za-z0-9_-]+)(?:\.([A-Za-z0-9_-]+))?\s*=\s*(.*)$/;
const VERSION_KEY = /^version\s*=\s*"([^"]*)"$/;
const STRING_VERSION = /^"([^"]*)"$/;
const TABLE_VERSION = /\bversion\s*=\s*"([^"]*)"/;

type Line = { section: string; text: string };

export const gates: Gates = {
  skeletonFile,
  brief: (brief) => {
    const startCommand = brief.match(START_COMMAND);
    return startCommand ? `The brief names the start command "${startCommand[0]}": the factory starts the app; remove it.` : undefined;
  },
  push,
};

class ManifestError extends Error {}

// Section-tagged, comment-free, non-blank lines; a header that does not close is a ManifestError.
function linesOf(content: string): Line[] {
  const lines: Line[] = [];
  let section = '';
  for (const raw of content.split('\n')) {
    const text = raw.replace(/(^|\s)#.*$/, '').trim();
    if (text === '') continue;
    if (text.startsWith('[')) {
      const header = text.match(SECTION_HEADER);
      if (!header) throw new ManifestError(`bad section header ${text}`);
      section = header[1].trim();
    } else {
      lines.push({ section, text });
    }
  }
  return lines;
}

function skeletonFile(path: string, content: string): string | undefined {
  if (path === MAIN_FILE && !content.includes(FACTORY_PORT)) return `${MAIN_FILE} must listen on port ${FACTORY_PORT}`;
  if (path !== MANIFEST) return undefined;
  try {
    const named = linesOf(content).some((line) => line.section === 'package' && /^name\s*=/.test(line.text));
    return named ? undefined : `${MANIFEST} needs a [package] section with a name key`;
  } catch {
    return `${MANIFEST} is not valid TOML; fix it and keep a [package] section with a name key`;
  }
}

// Reads `name = "1.2"`, `name = { version = "1.2", … }`, `name.version = "1.2"` and `[dependencies.name]` with `version = "1.2"`;
// entries without a version (path, git, workspace) are skipped.
function dependenciesOf(content: string): Record<string, string> {
  const found: Record<string, string> = {};
  for (const { section, text } of linesOf(content)) {
    const crate = section.match(CRATE_TABLE);
    if (crate) {
      const version = text.match(VERSION_KEY);
      if (version) found[crate[3]] = version[1];
      continue;
    }
    if (!DEPENDENCY_TABLE.test(section)) continue;
    const entry = text.match(ENTRY);
    if (!entry) throw new ManifestError(`bad dependency line ${text}`);
    const [, name, key, raw] = entry;
    const value = raw.trim();
    if (key !== undefined) {
      const version = key === 'version' ? value.match(STRING_VERSION) : null;
      if (version) found[name] = version[1];
      continue;
    }
    const version = value.startsWith('{') ? value.match(TABLE_VERSION) : value.match(STRING_VERSION);
    if (version) found[name] = version[1];
    else if (!value.startsWith('{')) throw new ManifestError(`bad dependency value ${text}`);
  }
  return found;
}

// Refuses a changed version of an existing dependency; notes the crates the branch adds.
async function push({ show, integration }: PushContext): Promise<PushCheck> {
  try {
    const staged = await show(`:${MANIFEST}`);
    const mine = staged === undefined ? {} : dependenciesOf(staged);
    const base = await show(`${integration}:${MANIFEST}`);
    const theirs = base === undefined ? {} : dependenciesOf(base);
    const problems: string[] = [];
    const changed = Object.keys(mine).filter((name) => name in theirs && theirs[name] !== mine[name]);
    if (changed.length) {
      const list = changed.map((name) => `${name} (${theirs[name]} on integration, ${mine[name]} here)`).join(', ');
      problems.push(`the version of an existing dependency changed: ${list}; restore the integration version in ${MANIFEST}`);
    }
    const names = Object.keys(mine).filter((name) => !(name in theirs));
    const added = names.map((name) => `${name}@${mine[name]}`);
    return { problems, notes: added.length ? [`Added dependencies: ${added.join(', ')}`] : [], added: names };
  } catch {
    return { problems: [`${MANIFEST} could not be read as TOML; fix its dependency sections`], notes: [] };
  }
}
