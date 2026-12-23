import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { commitChecked, pushBranch, runGit } from '../coder.ts';
import { registerGates } from '../gates.ts';
import { diffProblems, pushRefusal } from '../push-gate.ts';
import { skeletonProblem } from '../skeleton.ts';

process.env.GIT_CONFIG_GLOBAL = '/dev/null';
process.env.GIT_CONFIG_NOSYSTEM = '1';

const TEST_SCRIPT = 'node --test';
const FEATURE = 'agents/pod/feature';

// A working copy on a feature branch holding a manifest, a test with one assertion and its code, all pushed.
async function project() {
  const root = mkdtempSync(join(tmpdir(), 'gate-'));
  const remote = join(root, 'remote.git');
  const work = join(root, 'work');
  await runGit('pod', root, ['init', '--bare', '--initial-branch=main', remote]);
  await runGit('pod', root, ['clone', remote, work]);
  await runGit('pod', work, ['checkout', '-B', 'main']);
  mkdirSync(join(work, 'test'));
  writeFileSync(join(work, 'package.json'), JSON.stringify({ scripts: { test: TEST_SCRIPT } }));
  writeFileSync(join(work, 'a.js'), 'export const a = 1;\n');
  writeFileSync(join(work, 'test', 'a.test.js'), "import assert from 'node:assert';\nassert.equal(1, 1);\n");
  const git = (args: string[]) => runGit('pod', work, args);
  await git(['add', '--all']);
  await git(['commit', '--message', 'chore: first']);
  await git(['push', 'origin', 'HEAD']);
  await git(['checkout', '-b', FEATURE]);
  await git(['push', 'origin', 'HEAD']);
  return { work, remote, git };
}

async function refusal(change: (work: string) => void, message = 'feat: change') {
  const { work, remote, git } = await project();
  change(work);
  const head = await git(['rev-parse', 'HEAD']);
  const result = await pushBranch(git, message);
  assert.equal(result.isError, true);
  assert.equal(result.control, undefined);
  assert.equal(await runGit('pod', remote, ['rev-parse', FEATURE]), head);
  return (result.output?.[0] as { text: string }).text;
}

test('a clean change with a new test is pushed', async () => {
  const { work, git } = await project();
  writeFileSync(join(work, 'b.js'), 'export const b = 2;\n');
  writeFileSync(join(work, 'test', 'b.test.js'), "import assert from 'node:assert';\nassert.equal(2, 2);\n");
  const result = await pushBranch(git, 'feat: add b');
  assert.notEqual(result.isError, true);
  assert.deepEqual(result.control, { terminate: true });
});

test('the push checks receive the added and modified paths, not the deleted one', async () => {
  let seen: string[] | undefined;
  registerGates({ push: async ({ changed }) => { seen = changed; return { problems: [], notes: [] }; } });
  const { work, git } = await project();
  writeFileSync(join(work, 'b.js'), 'export const b = 2;\n');
  writeFileSync(join(work, 'a.js'), 'export const a = 3;\n');
  rmSync(join(work, 'package.json'));
  await pushRefusal(git, 'main');
  assert.deepEqual([...(seen ?? [])].sort(), ['a.js', 'b.js']);
});

test('a deleted test file is refused', async () => {
  const text = await refusal((work) => rmSync(join(work, 'test', 'a.test.js')));
  assert.match(text, /test\/a\.test\.js is a deleted test file/);
});

const DELETE_DIFF = 'diff --git a/agent/test/x.test.ts b/agent/test/x.test.ts\ndeleted file mode 100644\n--- a/agent/test/x.test.ts\n+++ /dev/null\n@@ -1 +0,0 @@\n-assert.ok(1);\n';
const RENAME_DIFF = 'diff --git a/agent/test/x.test.ts b/agent/y.ts\nsimilarity index 100%\nrename from agent/test/x.test.ts\nrename to agent/y.ts\n';

test('a deleted test file is allowed only when the brief names its path', () => {
  assert.deepEqual(diffProblems(DELETE_DIFF, 'delete agent/test/x.test.ts now'), []);
  for (const brief of [undefined, 'nothing named']) {
    const problems = diffProblems(DELETE_DIFF, brief);
    assert.equal(problems.length, 1);
    assert.match(problems[0], /^agent\/test\/x\.test\.ts is a deleted test file; .*the brief names its path/);
  }
});

test('a renamed-away test file is allowed only when the brief names its old path', () => {
  assert.deepEqual(diffProblems(RENAME_DIFF, 'move agent/test/x.test.ts'), []);
  assert.match(diffProblems(RENAME_DIFF, 'move it').join('\n'), /^agent\/test\/x\.test\.ts is a deleted test file/);
  assert.equal(diffProblems(RENAME_DIFF).length, 1);
});

test('a removed assertion is refused, a replaced one is not', async () => {
  const text = await refusal((work) => writeFileSync(join(work, 'test', 'a.test.js'), "import assert from 'node:assert';\n"));
  assert.match(text, /loses 1 assertion/);
  const { work, git } = await project();
  writeFileSync(join(work, 'test', 'a.test.js'), "import assert from 'node:assert';\nassert.equal(2, 2);\n");
  assert.notEqual((await pushBranch(git, 'test: reword')).isError, true);
});

test('a skipped test, a suppression and a stub are refused', async () => {
  const text = await refusal((work) => {
    writeFileSync(join(work, 'test', 'b.test.js'), "test.skip('x', () => {});\n");
    writeFileSync(join(work, 'a.js'), '// @ts-ignore\nexport const a = 1; // TODO later\n');
  });
  assert.match(text, /b\.test\.js:1 skips or narrows a test/);
  assert.match(text, /a\.js:1 silences a checker/);
  assert.match(text, /a\.js:2 leaves unfinished work/);
});

test('a new test file with no assertion is refused, one with an assertion is not', async () => {
  const text = await refusal((work) => writeFileSync(join(work, 'test', 'b.test.js'), "test('b', () => { b(); });\n"));
  assert.match(text, /b\.test\.js adds tests that assert nothing/);
  const { work, git } = await project();
  writeFileSync(join(work, 'test', 'b.test.js'), "test('b', () => { assert.equal(b(), 2); });\n");
  assert.notEqual((await pushBranch(git, 'test: b')).isError, true);
});

test('a todo route or identifier is not unfinished work', async () => {
  const { work, git } = await project();
  writeFileSync(join(work, 'todos.js'), "app.get('/todo', () => todos);\nconst TODO_LIMIT = 5;\n");
  assert.notEqual((await pushBranch(git, 'feat: todos')).isError, true);
});

test('a committed secret is refused by rule and location, and its value is never echoed', async () => {
  const awsKey = `${'AKIA'}${'ABCDEFGHIJKLMNOP'}`;
  const text = await refusal((work) => {
    writeFileSync(join(work, 'config.js'), `export const id = '${awsKey}';\n`);
  });
  assert.match(text, /config\.js:1 contains a secret \(aws-access-token\)/);
  assert.doesNotMatch(text, new RegExp(awsKey));
});

test('a secret in an earlier commit is refused at the final push', async () => {
  const { work, remote, git } = await project();
  writeFileSync(join(work, 'config.js'), `export const id = '${'AKIA'}${'ABCDEFGHIJKLMNOP'}';\n`);
  await git(['add', '--all']);
  await git(['commit', '--message', 'feat: config']);
  const result = await pushBranch(git, 'fix: nothing pending');
  assert.equal(result.isError, true);
  assert.match((result.output?.[0] as { text: string }).text, /config\.js:1 contains a secret/);
  assert.notEqual(await runGit('pod', remote, ['rev-parse', FEATURE]), await git(['rev-parse', 'HEAD']));
});

test('a commit holding a secret is refused and commits nothing, so a push without a message cannot carry one', async () => {
  const { work, git } = await project();
  const head = await git(['rev-parse', 'HEAD']);
  writeFileSync(join(work, 'config.js'), `export const id = '${'AKIA'}${'ABCDEFGHIJKLMNOP'}';\n`);
  await assert.rejects(commitChecked(git, 'feat: config'), /Nothing was committed[\s\S]*config\.js:1 contains a secret/);
  assert.equal(await git(['rev-parse', 'HEAD']), head);
  writeFileSync(join(work, 'config.js'), 'export const id = process.env.AWS_ACCESS_KEY_ID;\n');
  assert.match(await commitChecked(git, 'feat: config'), /^Committed /);
});

test('reading a credential from the environment is not a secret', async () => {
  const { work, git } = await project();
  writeFileSync(join(work, 'config.js'), "export const token = process.env.API_TOKEN;\nconst secretName = 'db';\n");
  assert.notEqual((await pushBranch(git, 'feat: config')).isError, true);
});

test('a hardcoded password in any language is refused even when it has low entropy, and is never echoed', async () => {
  const text = await refusal((work) => {
    writeFileSync(join(work, 'db.py'), "DB_PASSWORD = 'hunter2hunter2hunter2'\n");
    writeFileSync(join(work, 'conf.go'), 'var apiKey = "abcabcabcabcabcabc"\n');
  });
  assert.match(text, /db\.py:1 contains a secret \(hardcoded-credential\)/);
  assert.match(text, /conf\.go:1 contains a secret \(hardcoded-credential\)/);
  assert.doesNotMatch(text, /hunter2/);
});

test('a placeholder credential, a test fixture and an environment read are not refused', async () => {
  const { work, git } = await project();
  mkdirSync(join(work, 'test'), { recursive: true });
  writeFileSync(join(work, 'config.py'), "PASSWORD = 'changeme-changeme-changeme'\nTOKEN = os.environ['TOKEN']\n");
  writeFileSync(join(work, 'test', 'login.test.js'), "const password = 'hunter2hunter2hunter2';\nassert.ok(password);\n");
  const result = await pushBranch(git, 'feat: config');
  assert.notEqual(result.isError, true, JSON.stringify(result.output));
});

test('a shared skeleton file is refused when edited or deleted, and a new file beside it is not', async () => {
  const { work, git } = await project();
  writeFileSync(join(work, 'server.js'), 'const a = 1;\n');
  await git(['add', '--all']);
  await git(['commit', '--message', 'chore: shared skeleton']);
  await git(['push', 'origin', 'HEAD:main']);
  writeFileSync(join(work, 'server.js'), 'const a = 2;\n');
  const edited = await pushBranch(git, 'feat: edit skeleton');
  assert.equal(edited.isError, true);
  assert.match((edited.output?.[0] as { text: string }).text, /server\.js is a shared skeleton file/);
  rmSync(join(work, 'server.js'));
  assert.match(((await pushBranch(git, 'feat: delete skeleton')).output?.[0] as { text: string }).text, /server\.js is a shared skeleton file/);
  await git(['checkout', 'HEAD', '--', 'server.js']);
  writeFileSync(join(work, 'feature.js'), 'export const f = 1;\n');
  assert.notEqual((await pushBranch(git, 'feat: feature')).isError, true);
});

test('a removed factory/build is refused', async () => {
  const { work, git } = await project();
  mkdirSync(join(work, 'factory'));
  writeFileSync(join(work, 'factory', 'build'), '#!/bin/sh\nnpm test\n');
  await git(['add', '--all']);
  await git(['commit', '--message', 'chore: build script']);
  await git(['push', 'origin', 'HEAD:main']);
  rmSync(join(work, 'factory', 'build'));
  const result = await pushBranch(git, 'fix: drop build');
  assert.equal(result.isError, true);
  assert.match((result.output?.[0] as { text: string }).text, /factory\/build was removed/);
});

test('a commit message outside the form is refused', async () => {
  const text = await refusal((work) => writeFileSync(join(work, 'b.js'), 'export const b = 2;\n'), 'added b');
  assert.match(text, /commit message must be <type>: <what and why>/);
});

test('without a language extension, skeleton file contents of any stack pass; only their paths are checked', () => {
  const files = [{ path: 'main.go', content: 'package main\n' }, { path: 'server.js', content: 'listen(3000)' }, { path: 'package.json', content: '{' }];
  assert.equal(skeletonProblem(files), undefined);
  assert.match(skeletonProblem([{ path: '../escape', content: '' }]) ?? '', /relative/);
});

const addedLines = (file: string, ...lines: string[]) => `diff --git a/${file} b/${file}\n--- /dev/null\n+++ b/${file}\n@@ -0,0 +1,${lines.length} @@\n${lines.map((line) => `+${line}`).join('\n')}\n`;

// One violation and one clean control per language: the push checks hold for any stack a factory builds.
const LANGUAGES: Array<{ name: string; file: string; violating: string[]; clean: string[]; problem: RegExp }> = [
  { name: 'Go test with no check', file: 'pkg/util_test.go', violating: ['func TestA(t *testing.T) {', '  A()', '}'], clean: ['func TestA(t *testing.T) {', '  if A() != 1 { t.Errorf("got %d", A()) }', '}'], problem: /assert nothing/ },
  { name: 'Python unittest with no check', file: 'tests/test_util.py', violating: ['class T(unittest.TestCase):', '    def test_a(self):', '        a()'], clean: ['class T(unittest.TestCase):', '    def test_a(self):', '        self.assertEqual(a(), 1)'], problem: /assert nothing/ },
  { name: 'Rust test with no check', file: 'tests/util.rs', violating: ['#[test]', 'fn a() { util::a(); }'], clean: ['#[test]', 'fn a() { assert_eq!(util::a(), 1); }'], problem: /assert nothing/ },
  { name: 'Java test with no check', file: 'src/test/java/UtilTest.java', violating: ['@Test void a() { Util.a(); }'], clean: ['@Test void a() { assertEquals(1, Util.a()); }'], problem: /assert nothing/ },
  { name: 'Ruby spec with no check', file: 'spec/util_spec.rb', violating: ['it "works" do', '  a', 'end'], clean: ['it "works" do', '  expect(a).to eq(1)', 'end'], problem: /assert nothing/ },
  { name: 'Go test skipped', file: 'pkg/util_test.go', violating: ['t.Skip("later")'], clean: ['t.Errorf("x")'], problem: /skips or narrows/ },
  { name: 'Rust test ignored', file: 'tests/util.rs', violating: ['#[ignore]'], clean: ['assert_eq!(1, 1);'], problem: /skips or narrows/ },
  { name: 'Java test disabled', file: 'src/test/java/UtilTest.java', violating: ['@Disabled'], clean: ['assertEquals(1, 1);'], problem: /skips or narrows/ },
  { name: 'Python test skipped', file: 'tests/test_util.py', violating: ['@unittest.skip("later")'], clean: ['assert a() == 1'], problem: /skips or narrows/ },
  { name: 'Go lint silenced', file: 'pkg/util.go', violating: ['x := 1 //nolint'], clean: ['x := 1'], problem: /silences a checker/ },
  { name: 'Python lint silenced', file: 'util.py', violating: ['import os  # pylint: disable=unused-import'], clean: ['import os'], problem: /silences a checker/ },
  { name: 'Rust lint silenced', file: 'src/lib.rs', violating: ['#[allow(dead_code)]'], clean: ['#[derive(Debug)]'], problem: /silences a checker/ },
  { name: 'Rust stub', file: 'src/lib.rs', violating: ['fn a() -> i32 { todo!() }'], clean: ['fn a() -> i32 { 1 }'], problem: /unfinished work/ },
  { name: 'Python stub', file: 'util.py', violating: ['    raise NotImplementedError'], clean: ['    raise ValueError("x")'], problem: /unfinished work/ },
  { name: 'Python swallowed error', file: 'util.py', violating: ['except Exception: pass'], clean: ['except Exception: log()'], problem: /unfinished work/ },
  { name: 'Java empty catch', file: 'Util.java', violating: ['try { a(); } catch (Exception e) {}'], clean: ['try { a(); } catch (Exception e) { throw e; }'], problem: /unfinished work/ },
];

for (const { name, file, violating, clean, problem } of LANGUAGES) {
  test(`${name} is refused, and its clean form is not`, () => {
    assert.match(diffProblems(addedLines(file, ...violating)).join('\n'), problem);
    assert.deepEqual(diffProblems(addedLines(file, ...clean)), []);
  });
}

test('a test name that merely says should is not an assertion', () => {
  assert.match(diffProblems(addedLines('test/a.test.js', "it('should add', () => { add(); });")).join('\n'), /assert nothing/);
});

test('a push is refused, not waved through, when gitleaks cannot run', async () => {
  const bin = mkdtempSync(join(tmpdir(), 'only-git-'));
  symlinkSync(execFileSync('which', ['git'], { encoding: 'utf8' }).trim(), join(bin, 'git'));
  const path = process.env.PATH;
  const text = await refusal((work) => {
    writeFileSync(join(work, 'b.js'), 'export const b = 2;\n');
    process.env.PATH = bin;
  }).finally(() => {
    process.env.PATH = path;
  });
  assert.match(text, /gitleaks failed/);
});

test('a push is refused with gitleaks own error when gitleaks exits with a failure', async () => {
  const bin = mkdtempSync(join(tmpdir(), 'fake-gitleaks-'));
  writeFileSync(join(bin, 'gitleaks'), '#!/bin/sh\necho "config unreadable: boom" >&2\nexit 1\n');
  chmodSync(join(bin, 'gitleaks'), 0o755);
  const path = process.env.PATH;
  const text = await refusal((work) => {
    writeFileSync(join(work, 'b.js'), 'export const b = 2;\n');
    process.env.PATH = `${bin}:${path}`;
  }).finally(() => {
    process.env.PATH = path;
  });
  assert.match(text, /gitleaks failed/);
  assert.match(text, /config unreadable: boom/);
  assert.doesNotMatch(text, /Unexpected end of JSON input/);
});
