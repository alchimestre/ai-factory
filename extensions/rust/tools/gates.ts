import type { Gates, SharedGates, LanguageGates, PushCheck, PushContext, Wording } from '../../../agent/gates.ts';

// Injected by the extension loader: deploys copy this file away from agent/, so importing the runner by relative path breaks.
let runGates: SharedGates['runGates'];
export function useShared(shared: SharedGates): void {
  runGates = shared.runGates;
}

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

const language: LanguageGates = {
  startPattern: START_COMMAND,
  entryFile: MAIN_FILE,
  manifest: MANIFEST,
  parseManifest: (text) => new Map(Object.entries(dependenciesOf(text))),
};

const wording: Wording = {
  changed: (name, before, after) => `the version of an existing dependency changed in ${MANIFEST}: ${name} (${before} on integration, ${after} here); restore it`,
};

export const gates: Gates = {
  skeletonFile,
  brief: (brief) => runGates(language, { brief }, wording).problems[0],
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
  const shared = runGates(language, { file: { path, content } }, wording).problems[0];
  if (shared || path !== MANIFEST) return shared;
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

async function push({ show, integration }: PushContext): Promise<PushCheck> {
  return runGates(language, { manifests: { head: await show(`:${MANIFEST}`), base: await show(`${integration}:${MANIFEST}`) } }, wording);
}
