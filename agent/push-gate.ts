import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { SKELETON_COMMIT_SUBJECT } from './skeleton.ts';
import { promisify } from 'node:util';

export const COMMIT_MESSAGE_FORM = '<type>: <what and why>, with type feat, fix, refactor, test, docs or chore';
const COMMIT_MESSAGE = /^(feat|fix|refactor|test|docs|chore): \S/;

const TEST_FILE = /(\.test\.|\.spec\.|_test\.|_spec\.|Tests?\.(java|kt|scala|cs|swift|php)$|(^|\/)test_|(^|\/)(tests?|__tests__|spec)\/)/;
const ASSERTION = /assert|expect|\bshould\.|\.should\b|verify|raises|panics|\bmust\b|\brequire\.[A-Z]|\bt\.(Error|Errorf|Fatal|Fatalf|Fail|FailNow)\b|toBe|toEqual/i;
const SUPPRESSION = /@ts-ignore|@ts-nocheck|eslint-disable|biome-ignore|# *noqa|# *type: *ignore|# *pyright: *ignore|# *pylint: *disable|rubocop:disable|istanbul ignore|c8 ignore|pragma: no cover|nosemgrep|nosec|nolint|NOLINT|@SuppressWarnings|#pragma warning disable|#\[allow\(|noinspection|gitleaks:allow|Stryker disable/;
const STUB = /throw new Error\(.*not implemented|\b(unimplemented|todo)!\(|raise NotImplementedError|NotImplementedException|panic\(["']not implemented|except\b[^:\n]*:\s*pass\b|catch\s*(\([^)]*\))?\s*\{\s*\}|(\/\/|#|\/\*)\s*TODO\b/i;
const SKIP = /\.(skip|only|todo)\b|\bx(it|describe|context|test)\(|^\s*x(it|describe|context)\b|^\s*skip\s+['"]|@pytest\.mark\.(skip|xfail)|pytest\.skip\(|@unittest\.skip|\bt\.Skip(f|Now)?\(|#\[ignore\]|@Disabled|@Ignore\b|markTestSkipped/;
const GUTTED_TEST_SCRIPT = /^\s*(exit\s+0|true|echo\b|:)/;
const GATE_SCRIPTS = ['factory/build', 'factory/run'];

export function commitMessageProblem(message: string): string | undefined {
  return COMMIT_MESSAGE.test(message) ? undefined : `commit message must be ${COMMIT_MESSAGE_FORM}`;
}

type Change = { file: string; line: number; text: string };
type ParsedDiff = { added: Change[]; removed: Change[]; deleted: string[] };

// Walks a `--unified=0` diff. `---` and `+++` are file headers only before a file's first hunk.
export function parseDiff(diff: string): ParsedDiff {
  const parsed: ParsedDiff = { added: [], removed: [], deleted: [] };
  let file = '';
  let oldFile = '';
  let inHeader = false;
  let oldLine = 0;
  let newLine = 0;
  for (const line of diff.split('\n')) {
    if (line.startsWith('diff ')) inHeader = true;
    else if (line.startsWith('@@')) {
      inHeader = false;
      const hunk = /^@@ -(\d+)(?:,\d+)? \+(\d+)/.exec(line);
      if (hunk) [oldLine, newLine] = [Number(hunk[1]), Number(hunk[2])];
    } else if (inHeader) {
      if (line.startsWith('--- ')) oldFile = line.slice(4).replace(/^a\//, '');
      if (line.startsWith('+++ ')) {
        const target = line.slice(4).replace(/^b\//, '');
        file = target === '/dev/null' ? oldFile : target;
        if (target === '/dev/null') parsed.deleted.push(file);
      }
    } else if (line.startsWith('+')) parsed.added.push({ file, line: newLine++, text: line.slice(1) });
    else if (line.startsWith('-')) parsed.removed.push({ file, line: oldLine++, text: line.slice(1) });
  }
  return parsed;
}

// The reasons a branch diff fails the push checks: skipped or deleted tests, fewer assertions, silenced checkers, stubs.
export function diffProblems(diff: string): string[] {
  const { added, removed, deleted } = parseDiff(diff);
  const problems: string[] = [];
  for (const { file, line, text } of added) {
    if (SUPPRESSION.test(text)) problems.push(`${file}:${line} silences a checker; fix the cause instead`);
    if (STUB.test(text)) problems.push(`${file}:${line} leaves unfinished work (stub, empty catch or TODO); implement it`);
    if (TEST_FILE.test(file) && SKIP.test(text)) problems.push(`${file}:${line} skips or narrows a test; make it pass instead`);
  }
  const addedByFile = Map.groupBy(added.filter((change) => TEST_FILE.test(change.file)), (change) => change.file);
  for (const [file, lines] of addedByFile) {
    if (!removed.some((change) => change.file === file) && !lines.some((change) => ASSERTION.test(change.text))) problems.push(`${file} adds tests that assert nothing; assert the behaviour`);
  }
  for (const file of deleted) if (TEST_FILE.test(file)) problems.push(`${file} is a deleted test file; restore it`);
  const assertions = (changes: Change[], file: string) => changes.filter((change) => change.file === file && ASSERTION.test(change.text)).length;
  for (const file of new Set(removed.filter((change) => TEST_FILE.test(change.file) && !deleted.includes(change.file)).map((change) => change.file))) {
    const lost = assertions(removed, file) - assertions(added, file);
    if (lost > 0) problems.push(`${file} loses ${lost} assertion(s); keep every assertion`);
  }
  return problems;
}

// The reasons the project's own gates changed: its test script and the sandbox's factory/build and factory/run.
export function gateProblems(base: { testScript?: string; files: string[] }, now: { testScript?: string; files: string[] }): string[] {
  const problems: string[] = [];
  if (base.testScript !== undefined && now.testScript !== base.testScript) problems.push('scripts.test in package.json changed; restore it and add tests instead');
  if (now.testScript !== undefined && GUTTED_TEST_SCRIPT.test(now.testScript)) problems.push('scripts.test in package.json runs no tests');
  for (const script of GATE_SCRIPTS) if (base.files.includes(script) && !now.files.includes(script)) problems.push(`${script} was removed; the sandbox needs it`);
  return problems;
}

type Git = (args: string[]) => Promise<string>;
type Leak = { RuleID: string; File: string; StartLine: number };

const runFile = promisify(execFile);
const GITLEAKS_LEAKS_FOUND = 1;
const GITLEAKS_MAX_OUTPUT_BYTES = 10_000_000;
const GITLEAKS_CONFIG = fileURLToPath(new URL('./gitleaks.toml', import.meta.url));

// Leaks in the staged changes and in the commits since `base`, as `rule file:line`. The values are redacted. A gitleaks error throws, so a scan that did not run never reads as clean.
async function leaks(root: string, base: string): Promise<string[]> {
  const common = ['--config', GITLEAKS_CONFIG, '--redact', '--no-banner', '--no-color', '--report-format', 'json', '--report-path', '-'];
  const found: Leak[] = [];
  for (const scope of [['--staged'], ['--log-opts', `${base}..HEAD`]]) {
    try {
      await runFile('gitleaks', ['git', ...scope, ...common, root], { maxBuffer: GITLEAKS_MAX_OUTPUT_BYTES });
    } catch (error) {
      const { code, stdout } = error as { code?: unknown; stdout?: string };
      if (code !== GITLEAKS_LEAKS_FOUND) throw new Error(`gitleaks failed: ${String(error)}`);
      found.push(...(JSON.parse(stdout ?? '[]') as Leak[]));
    }
  }
  return [...new Set(found.map(({ RuleID, File, StartLine }) => `${File}:${StartLine} contains a secret (${RuleID}); remove it and read it from the environment`))];
}

// The staged paths that the skeleton commit on `source` installed: they are shared, and the merge refuses a branch that changes them.
async function skeletonEdits(git: Git, source: string, base: string): Promise<string[]> {
  const installed = await git(['log', `origin/${source}`, '--format=', '--name-only', `--grep=^${SKELETON_COMMIT_SUBJECT}$`]);
  const shared = new Set(installed.split('\n').filter(Boolean));
  const changed = (await git(['diff', '--cached', '--name-only', '--no-renames', base, '--'])).split('\n').filter(Boolean);
  return changed.filter((path) => shared.has(path)).map((path) => `${path} is a shared skeleton file; never edit it, build on it instead`);
}

// The refusal text for the branch's pending state against its merge base with `source`, else undefined. Stages everything, as the commit will.
export async function pushRefusal(git: Git, source: string): Promise<string | undefined> {
  await git(['add', '--all']);
  const base = await git(['merge-base', 'HEAD', `origin/${source}`]);
  const diff = await git(['diff', '--cached', '--unified=0', '--find-renames', base, '--']);
  const problems = [...diffProblems(diff), ...(await skeletonEdits(git, source, base)), ...(await leaks(await git(['rev-parse', '--show-toplevel']), base))];
  const show = async (spec: string) => git(['show', spec]).catch(() => undefined);
  const testScriptOf = (manifest: string | undefined) => {
    const scripts: unknown = manifest === undefined ? undefined : JSON.parse(manifest).scripts;
    const script = scripts && typeof scripts === 'object' && 'test' in scripts ? scripts.test : undefined;
    return typeof script === 'string' ? script : undefined;
  };
  const filesOf = async (tree: string) => (await Promise.all(GATE_SCRIPTS.map(async (script) => ((await show(`${tree}:${script}`)) === undefined ? '' : script)))).filter(Boolean);
  problems.push(...gateProblems(
    { testScript: testScriptOf(await show(`${base}:package.json`)), files: await filesOf(base) },
    { testScript: testScriptOf(await show(':package.json')), files: await filesOf('') },
  ));
  if (problems.length === 0) return undefined;
  return `Nothing was committed or pushed: the change fails the push checks.\n${problems.map((problem) => `- ${problem}`).join('\n')}`;
}
