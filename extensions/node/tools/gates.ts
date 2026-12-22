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
async function push({ show, base, integration, changed }: PushContext): Promise<PushCheck> {
  const staged = await show(`:${MANIFEST}`);
  const outcome = runGates(language, { manifests: { head: staged, base: await show(`${integration}:${MANIFEST}`) } }, wording);
  const absence = await absenceProblems(show, changed);
  return { ...outcome, problems: [...scriptProblems(staged, await show(`${base}:${MANIFEST}`)), ...outcome.problems, ...absence] };
}

const CANDIDATE = /\.(js|mjs|cjs|ts|html)$/;
const TEST_PATH = /\.(test|spec)\.|(^|\/)(test|tests|__tests__)\//;
const WHOLE_PAGE = /(html|body|page|text)$/i;
const ATTRIBUTE_NAME = /^[a-z][a-z0-9-]*$/;
const SUBJECT = '(?<subject>[\\w$]+(?:\\.[\\w$]+)*)';
const ABSENCE_FORMS = [
  new RegExp(`(?:assert\\.)?doesNotMatch\\(\\s*${SUBJECT}\\s*,\\s*\\/(?<pattern>(?:\\\\.|[^/\\\\])+)\\/[a-z]*`),
  new RegExp(`!\\s*${SUBJECT}\\.includes\\((?<quote>['"])(?<text>[^'"]*)\\k<quote>\\)`),
  new RegExp(`(?:assert\\.)?(?:strictEqual|equal)\\(\\s*${SUBJECT}\\.includes\\((?<quote>['"])(?<text>[^'"]*)\\k<quote>\\)\\s*,\\s*false`),
];
// The assignment must end at `.text()`: a tag extracted from the text in the same expression is not the whole page.
const TEXT_VARIABLE = /([\w$]+)\s*=(?!=)[^;\n]*\.text\(\)\)*\s*(?:;|$)/gm;

// The first source whose CSS selects on [name] ahead of a rule body.
function selectingSource(sources: Map<string, string>, name: string): string | undefined {
  const selector = new RegExp(`\\[${name}(?:=[^\\]]*)?\\][^{}();]*\\{`);
  return [...sources].find(([, content]) => selector.test(content))?.[0];
}

// One problem per test line that asserts the whole page lacks an attribute the sources' CSS selects on.
async function absenceProblems(show: PushContext['show'], changed: string[]): Promise<string[]> {
  const candidates = changed.filter((path) => CANDIDATE.test(path));
  const contents = await Promise.all(candidates.map(async (path) => [path, await show(`:${path}`)] as const));
  const sources = new Map(contents.flatMap(([path, content]): [string, string][] => (content === undefined || TEST_PATH.test(path) ? [] : [[path, content]])));
  if (sources.size === 0) return [];
  const problems: string[] = [];
  for (const [path, content] of contents) {
    if (content === undefined || !TEST_PATH.test(path)) continue;
    const textVariables = new Set([...content.matchAll(TEXT_VARIABLE)].map((match) => match[1]));
    content.split('\n').forEach((line, index) => {
      const found = ABSENCE_FORMS.map((form) => form.exec(line)?.groups).find((groups) => groups !== undefined);
      if (!found) return;
      const { subject, pattern, text } = found;
      if (!WHOLE_PAGE.test(subject) && !textVariables.has(subject)) return;
      const names = (pattern ?? text).split(pattern === undefined ? '\0' : '|');
      for (const name of names) {
        const source = ATTRIBUTE_NAME.test(name) ? selectingSource(sources, name) : undefined;
        if (source === undefined) continue;
        problems.push(`${path}:${index + 1} asserts that the whole page lacks ${name}, but the CSS in ${source} selects on [${name}], so the assertion can match the style rule; check the element's own tag instead, for example /<textarea[^>]*${name}/`);
        return;
      }
    });
  }
  return problems;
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
