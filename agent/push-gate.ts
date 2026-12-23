import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { pushCheck } from './gates.ts';
import { SKELETON_COMMIT_SUBJECT } from './skeleton.ts';
import { promisify } from 'node:util';
import { briefNamesPath } from './brief-path.ts';

export const COMMIT_MESSAGE_FORM = '<type>: <what and why>, with type feat, fix, refactor, test, docs or chore';
const COMMIT_MESSAGE = /^(feat|fix|refactor|test|docs|chore): \S/;

const TEST_FILE = /(\.test\.|\.spec\.|_test\.|_spec\.|Tests?\.(java|kt|scala|cs|swift|php)$|(^|\/)test_|(^|\/)(tests?|__tests__|spec)\/)/;
const ASSERTION = /assert|expect|\bshould\.|\.should\b|verify|raises|panics|\bmust\b|\brequire\.[A-Z]|\bt\.(Error|Errorf|Fatal|Fatalf|Fail|FailNow)\b|toBe|toEqual/i;
const SUPPRESSION = /@ts-ignore|@ts-nocheck|eslint-disable|biome-ignore|# *noqa|# *type: *ignore|# *pyright: *ignore|# *pylint: *disable|rubocop:disable|istanbul ignore|c8 ignore|pragma: no cover|nosemgrep|nosec|nolint|NOLINT|@SuppressWarnings|#pragma warning disable|#\[allow\(|noinspection|gitleaks:allow|Stryker disable/;
const STUB = /throw new Error\(.*not implemented|\b(unimplemented|todo)!\(|raise NotImplementedError|NotImplementedException|panic\(["']not implemented|except\b[^:\n]*:\s*pass\b|catch\s*(\([^)]*\))?\s*\{\s*\}|(\/\/|#|\/\*)\s*TODO\b/i;
const SKIP = /\.(skip|only|todo)\b|\bx(it|describe|context|test)\(|^\s*x(it|describe|context)\b|^\s*skip\s+['"]|@pytest\.mark\.(skip|xfail)|pytest\.skip\(|@unittest\.skip|\bt\.Skip(f|Now)?\(|#\[ignore\]|@Disabled|@Ignore\b|markTestSkipped/;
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
// A deleted or renamed-away test file is allowed only when the brief contains its path (the rule of deleteRefusal in coder.ts).
export function diffProblems(diff: string, brief?: string): string[] {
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
  const renamedAway = diff.split('\n').filter((line) => line.startsWith('rename from ')).map((line) => line.slice('rename from '.length));
  for (const file of new Set([...deleted, ...renamedAway])) {
    if (TEST_FILE.test(file) && !briefNamesPath(brief, file)) problems.push(`${file} is a deleted test file; a test file may only be deleted when the brief names its path`);
  }
  const assertions = (changes: Change[], file: string) => changes.filter((change) => change.file === file && ASSERTION.test(change.text)).length;
  for (const file of new Set(removed.filter((change) => TEST_FILE.test(change.file) && !deleted.includes(change.file)).map((change) => change.file))) {
    const lost = assertions(removed, file) - assertions(added, file);
    if (lost > 0) problems.push(`${file} loses ${lost} assertion(s); keep every assertion`);
  }
  return problems;
}

// The sandbox's factory/build and factory/run scripts that the branch removed.
export function gateProblems(baseFiles: string[], nowFiles: string[]): string[] {
  return GATE_SCRIPTS.filter((script) => baseFiles.includes(script) && !nowFiles.includes(script)).map((script) => `${script} was removed; the sandbox needs it`);
}

type Git = (args: string[]) => Promise<string>;
type Leak = { RuleID: string; File: string; StartLine: number };

const runFile = promisify(execFile);
const GITLEAKS_LEAKS_FOUND = 3;
const GITLEAKS_MAX_OUTPUT_BYTES = 10_000_000;
const GITLEAKS_CONFIG = fileURLToPath(new URL('./gitleaks.toml', import.meta.url));

const STAGED = ['--staged'];

// Leaks in each gitleaks scope, as `rule file:line`. The values are redacted. A gitleaks error throws, so a scan that did not run never reads as clean.
async function leaks(root: string, scopes: string[][]): Promise<string[]> {
  const common = ['--config', GITLEAKS_CONFIG, '--redact', '--no-banner', '--no-color', '--report-format', 'json', '--report-path', '-', '--exit-code', String(GITLEAKS_LEAKS_FOUND)];
  // The scopes are scanned at the same time; their results are joined in scope order.
  const scanned = await Promise.all(scopes.map(async (scope): Promise<Leak[]> => {
    try {
      await runFile('gitleaks', ['git', ...scope, ...common, root], { maxBuffer: GITLEAKS_MAX_OUTPUT_BYTES });
      return [];
    } catch (error) {
      const { code, stdout } = error as { code?: unknown; stdout?: string };
      if (code !== GITLEAKS_LEAKS_FOUND) throw new Error(`gitleaks failed: ${String(error)}`);
      return JSON.parse(stdout ?? '[]') as Leak[];
    }
  }));
  const found = scanned.flat();
  return [...new Set(found.map(({ RuleID, File, StartLine }) => `${File}:${StartLine} contains a secret (${RuleID}); remove it and read it from the environment`))];
}

// The refusal text when the pending changes hold a secret. Stages everything, as the commit will.
export async function stagedLeakRefusal(git: Git): Promise<string | undefined> {
  await git(['add', '--all']);
  const found = await leaks(await git(['rev-parse', '--show-toplevel']), [STAGED]);
  return found.length ? `Nothing was committed: the changes hold a secret.\n${found.map((leak) => `- ${leak}`).join('\n')}` : undefined;
}

// The staged paths that the skeleton commit on `source` installed: they are shared, and the merge refuses a branch that changes them.
async function skeletonEdits(git: Git, source: string, base: string): Promise<string[]> {
  const installed = await git(['log', `origin/${source}`, '--format=', '--name-only', `--grep=^${SKELETON_COMMIT_SUBJECT}$`]);
  const shared = new Set(installed.split('\n').filter(Boolean));
  const changed = (await git(['diff', '--cached', '--name-only', '--no-renames', base, '--'])).split('\n').filter(Boolean);
  return changed.filter((path) => shared.has(path)).map((path) => `${path} is a shared skeleton file; never edit it, build on it instead`);
}

// The added dependencies whose name the brief does not mention.
function unnamedDependencies(added: string[], brief: string): string[] {
  return added.filter((name) => !new RegExp(`(?<![\\w-])${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![\\w-])`, 'i').test(brief));
}

// The refusal text for the branch's pending state against its merge base with `source`, else the extensions' notes for the coder.
// Stages everything, as the commit will. With a `brief`, a dependency the branch adds must be named in it.
export async function pushRefusal(git: Git, source: string, brief?: string): Promise<{ refusal?: string; notes: string[] }> {
  await git(['add', '--all']);
  const base = await git(['merge-base', 'HEAD', `origin/${source}`]);
  const diff = await git(['diff', '--cached', '--unified=0', '--find-renames', base, '--']);
  const scopes = [STAGED, ['--log-opts', `${base}..HEAD`]];
  const show = async (spec: string) => git(['show', spec]).catch(() => undefined);
  const changed = (await git(['diff', '--cached', '--name-only', '--diff-filter=AMR', '--find-renames', base, '--'])).split('\n').filter(Boolean);
  const filesOf = async (tree: string) => (await Promise.all(GATE_SCRIPTS.map(async (script) => ((await show(`${tree}:${script}`)) === undefined ? '' : script)))).filter(Boolean);
  // The checks do not read each other's output: they run at once, and their problems are listed in this declared order.
  const [skeleton, secrets, gates, stack] = await Promise.all([
    skeletonEdits(git, source, base),
    git(['rev-parse', '--show-toplevel']).then((root) => leaks(root, scopes)),
    Promise.all([filesOf(base), filesOf('')]).then(([baseFiles, nowFiles]) => gateProblems(baseFiles, nowFiles)),
    pushCheck({ show, base, integration: `origin/${source}`, changed }),
  ]);
  const problems = [...diffProblems(diff, brief), ...skeleton, ...secrets, ...gates, ...stack.problems];
  if (brief !== undefined) {
    const unnamed = unnamedDependencies(stack.added ?? [], brief);
    problems.push(...unnamed.map((name) => `the branch adds the dependency ${name}, which the brief does not name; drop it, or use only the dependencies the brief names`));
  }
  if (problems.length === 0) return { notes: stack.notes };
  return { refusal: `Nothing was committed or pushed: the change fails the push checks.\n${problems.map((problem) => `- ${problem}`).join('\n')}`, notes: [] };
}
