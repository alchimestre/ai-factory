import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { renderBrief } from '../../../agent/brief.ts';
import { pushBranch, runGit } from '../../../agent/coder.ts';
import { registerGates } from '../../../agent/gates.ts';
import { skeletonProblem } from '../../../agent/skeleton.ts';
import { runGates } from '../../../agent/gates.ts';
import { useShared, gates } from '../tools/gates.ts';

useShared({ runGates });

process.env.GIT_CONFIG_GLOBAL = '/dev/null';
process.env.GIT_CONFIG_NOSYSTEM = '1';
registerGates(gates);

const FEATURE = 'agents/pod/feature';
const PACKAGE = '[package]\nname = "app"\nversion = "0.1.0"\n';
const textOf = (result: { output?: unknown[] }) => (result.output?.[0] as { text: string }).text;

// A working copy on a feature branch; `onMain` is the Cargo.toml pushed to main first, `local` the pending one.
async function project(onMain: string | undefined, local: string | undefined) {
  const root = mkdtempSync(join(tmpdir(), 'rust-gates-'));
  const remote = join(root, 'remote.git');
  const work = join(root, 'work');
  await runGit('pod', root, ['init', '--bare', '--initial-branch=main', remote]);
  await runGit('pod', root, ['clone', remote, work]);
  const git = (args: string[]) => runGit('pod', work, args);
  await git(['checkout', '-B', 'main']);
  writeFileSync(join(work, 'a.txt'), 'a');
  if (onMain !== undefined) writeFileSync(join(work, 'Cargo.toml'), onMain);
  await git(['add', '--all']);
  await git(['commit', '--message', 'chore: first']);
  await git(['push', 'origin', 'HEAD']);
  await git(['checkout', '-b', FEATURE]);
  await git(['push', 'origin', 'HEAD']);
  if (local !== undefined) writeFileSync(join(work, 'Cargo.toml'), local);
  return { git };
}

test('a skeleton with a main on 8080 and a named package is accepted', () => {
  const files = [{ path: 'src/main.rs', content: 'fn main() { bind("0.0.0.0:8080"); }' }, { path: 'Cargo.toml', content: `${PACKAGE}\n[[bin]]\nname = "app"\n` }];
  assert.equal(skeletonProblem(files), undefined);
});

test('a skeleton that breaks the Rust rules is refused', () => {
  const problem = (path: string, content: string) => skeletonProblem([{ path, content }]);
  assert.match(problem('src/main.rs', 'bind(3000)') ?? '', /src\/main\.rs must listen on port 8080/);
  assert.match(problem('Cargo.toml', '[dependencies]\nserde = "1"\n') ?? '', /Cargo\.toml needs a \[package\]/);
  assert.match(problem('Cargo.toml', '[package]\nversion = "1"\n') ?? '', /Cargo\.toml needs a \[package\]/);
  assert.match(problem('Cargo.toml', '[package\nname = "a"') ?? '', /Cargo\.toml is not valid/);
});

test('a brief naming a start command is refused, an ordinary one is not', () => {
  const fields = { feature: 'greet', objective: 'Greet.', interface: 'GET /hello', boundaries: 'No auth.', acceptance: ['Says hello'], dependsOn: [], scope: 'S', reviews: ['code'] };
  for (const command of ['cargo run --release', 'target/release/app']) {
    const rendered = renderBrief({ ...fields, projectFacts: [`Run it with ${command}`] });
    assert.match('error' in rendered ? rendered.error : '', /start command/, command);
  }
  assert.ok('brief' in renderBrief({ ...fields, projectFacts: ['Crates are fetched by the factory'] }));
});

test('a push that changes an existing dependency version is refused naming both', async () => {
  const { git } = await project(`${PACKAGE}\n[dependencies]\nserde = "1.0.200"\n`, `${PACKAGE}\n[dependencies]\nserde = { version = "1.0.210", features = ["derive"] }\n`);
  const result = await pushBranch(git, 'feat: bump');
  assert.equal(result.isError, true);
  assert.match(textOf(result), /serde \(1\.0\.200 on integration, 1\.0\.210 here\)/);
});

test('a push that adds a dev-dependency succeeds and lists it', async () => {
  const { git } = await project(`${PACKAGE}\n[dependencies]\nserde = "1.0.200"\n`, `${PACKAGE}\n[dependencies]\nserde = "1.0.200" # same\n\n[dev-dependencies]\ntempfile = "3.10"\n`);
  const result = await pushBranch(git, 'feat: add tempfile');
  assert.notEqual(result.isError, true);
  assert.match(textOf(result), /Added dependencies: tempfile@3\.10/);
});

test('a Cargo.toml added on the branch counts every crate as added', async () => {
  const { git } = await project(undefined, `${PACKAGE}\n[dependencies]\na = "1"\nb = { path = "../b" }\nc = { version = "2" }\n`);
  const result = await pushBranch(git, 'feat: manifest');
  assert.notEqual(result.isError, true);
  assert.match(textOf(result), /Added dependencies: a@1, c@2/);
});

test('a version changed in a [dependencies.<crate>] table is refused', async () => {
  const { git } = await project(`${PACKAGE}\n[dependencies.serde]\nversion = "1.0.200"\nfeatures = [\n  "derive",\n]\n`, `${PACKAGE}\n[dependencies.serde]\nversion = "1.0.210"\nfeatures = [\n  "derive",\n]\n`);
  const result = await pushBranch(git, 'feat: bump');
  assert.equal(result.isError, true);
  assert.match(textOf(result), /serde \(1\.0\.200 on integration, 1\.0\.210 here\)/);
});

test('workspace, dotted and target-specific dependencies are read, not refused', async () => {
  const onMain = `${PACKAGE}\n[workspace.dependencies]\nserde = "1.0.200"\n\n[dependencies]\nserde.workspace = true\nlog.version = "0.4"\n`;
  const local = `${onMain}\n[target.'cfg(unix)'.dependencies]\nlibc = "0.2"\n`;
  const { git } = await project(onMain, local);
  const result = await pushBranch(git, 'feat: libc');
  assert.notEqual(result.isError, true, textOf(result));
  assert.match(textOf(result), /Added dependencies: libc@0\.2$/m);
});

test('a malformed Cargo.toml is refused naming the file', async () => {
  const { git } = await project(PACKAGE, `${PACKAGE}\n[dependencies]\nserde 1.0\n`);
  const result = await pushBranch(git, 'feat: broken');
  assert.equal(result.isError, true);
  assert.match(textOf(result), /Cargo\.toml/);
});
