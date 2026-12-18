import { randomInt } from 'node:crypto';
import { crc32 } from 'node:zlib';
import type { Gates, SharedGates, LanguageGates, PushCheck, PushContext, Wording } from '../../../agent/gates.ts';

// Injected by the extension loader: deploys copy this file away from agent/, so importing the runner by relative path breaks.
let runGates: SharedGates['runGates'];
export function useShared(shared: SharedGates): void {
  runGates = shared.runGates;
}

const MAIN_FILE = 'src/main.zig';
const BUILD_FILE = 'build.zig';
const MANIFEST = 'build.zig.zon';
const BUILD_MARKERS = ['b.step("test"', 'addExecutable'];
const START_COMMAND = /zig build run|zig-out\/bin/;
const PACKAGE_NAME = /\.name\s*=\s*\.([A-Za-z_][A-Za-z0-9_]*)/;
const FINGERPRINT = /\.fingerprint\s*=\s*0x([0-9a-fA-F]+)/;
const HEX = 16;
const FINGERPRINT_DIGITS = 16;
const HALF_BITS = 32n;
const LOW_HALF = 0xffffffffn;
const RANDOM_ID_LIMIT = 0x7fffffff;

// Dependency name to its `.hash` (undefined for a path dependency).
type Dependencies = Record<string, string | undefined>;

// A dependency's version is its `.hash`; a path dependency has none and reads as the empty string.
const language: LanguageGates = {
  startPattern: START_COMMAND,
  entryFile: MAIN_FILE,
  manifest: MANIFEST,
  parseManifest: (text) => {
    try {
      return new Map(Object.entries(parseDependencies(text)).map(([name, hash]): [string, string] => [name, hash ?? '']));
    } catch (error) {
      throw new Error(`${MANIFEST} cannot be parsed: ${error instanceof Error ? error.message : String(error)}`);
    }
  },
};

const wording: Wording = {
  changed: (name) => `the .hash of the dependency ${name} changed; restore it in ${MANIFEST}`,
  added: (name) => name,
};

export const gates: Gates = {
  skeletonFile,
  brief: (brief) => runGates(language, { brief }, wording).problems[0],
  push,
};

function skeletonFile(path: string, content: string): string | undefined {
  const shared = runGates(language, { file: { path, content } }, wording).problems[0];
  if (shared) return shared;
  if (path === MANIFEST) return fingerprintProblem(content);
  if (path !== BUILD_FILE) return undefined;
  const missing = BUILD_MARKERS.find((marker) => !content.includes(marker));
  if (missing === undefined) return undefined;
  return `${BUILD_FILE} must contain \`${missing}\`: add a "test" step and one installed executable (addExecutable)`;
}

// Zig rejects a build.zig.zon whose fingerprint does not carry the CRC-32 of the package name in its upper half; the lower half is a random id, neither 0 nor all ones.
function fingerprintProblem(content: string): string | undefined {
  const name = content.match(PACKAGE_NAME)?.[1];
  if (!name) return `${MANIFEST} needs a package name such as \`.name = .app\``;
  const written = content.match(FINGERPRINT)?.[1];
  const value = written ? BigInt(`0x${written}`) : 0n;
  const checksum = BigInt(crc32(name));
  const id = value & LOW_HALF;
  if (written && value >> HALF_BITS === checksum && id !== 0n && id !== LOW_HALF) return undefined;
  const validId = id !== 0n && id !== LOW_HALF ? id : BigInt(randomInt(1, RANDOM_ID_LIMIT));
  const fingerprint = `0x${((checksum << HALF_BITS) | validId).toString(HEX).padStart(FINGERPRINT_DIGITS, '0')}`;
  return `${MANIFEST} needs \`.fingerprint = ${fingerprint}\` for the package name .${name}; Zig refuses any other value`;
}

async function push({ show, integration }: PushContext): Promise<PushCheck> {
  return runGates(language, { manifests: { head: await show(`:${MANIFEST}`), base: await show(`${integration}:${MANIFEST}`) } }, wording);
}

function stripComments(text: string): string {
  let out = '';
  let inString = false;
  for (let i = 0; i < text.length; i++) {
    const char = text[i];
    if (inString) {
      if (char === '\\') out += text[i++];
      else if (char === '"') inString = false;
    } else if (char === '"') inString = true;
    else if (char === '/' && text[i + 1] === '/') {
      while (i < text.length && text[i] !== '\n') i++;
      out += '\n';
      continue;
    }
    out += char;
  }
  return out;
}

// Throws when the `.dependencies` struct is malformed.
export function parseDependencies(source: string): Dependencies {
  const text = stripComments(source);
  const found = text.match(/\.dependencies\s*=\s*\.\{/);
  if (!found) {
    if (/\.dependencies\b/.test(text)) throw new Error('bad dependencies');
    return {};
  }
  const result: Dependencies = {};
  let pos = (found.index ?? 0) + found[0].length;
  for (;;) {
    pos = skipSeparators(text, pos);
    if (text[pos] === '}') return result;
    const entry = text.slice(pos).match(/^\.(?:([A-Za-z_][A-Za-z0-9_]*)|@"([^"]+)")\s*=\s*\.\{/);
    if (!entry) throw new Error('bad dependency entry');
    const bodyStart = pos + entry[0].length;
    const bodyEnd = matchingBrace(text, bodyStart);
    result[entry[1] ?? entry[2]] = text.slice(bodyStart, bodyEnd).match(/\.hash\s*=\s*"([^"]*)"/)?.[1];
    pos = bodyEnd + 1;
  }
}

function skipSeparators(text: string, from: number): number {
  let pos = from;
  while (pos < text.length && /[\s,]/.test(text.charAt(pos))) pos++;
  if (pos >= text.length) throw new Error('unterminated dependencies');
  return pos;
}

// Index of the `}` closing a struct whose body starts at `from`.
function matchingBrace(text: string, from: number): number {
  let depth = 1;
  let inString = false;
  for (let i = from; i < text.length; i++) {
    const char = text[i];
    if (inString) {
      if (char === '\\') i++;
      else if (char === '"') inString = false;
    } else if (char === '"') inString = true;
    else if (char === '{') depth++;
    else if (char === '}' && --depth === 0) return i;
  }
  throw new Error('unterminated struct');
}
