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
import { useShared, gates, parseDependencies } from '../tools/gates.ts';

useShared({ runGates });

process.env.GIT_CONFIG_GLOBAL = '/dev/null';
process.env.GIT_CONFIG_NOSYSTEM = '1';
registerGates(gates);

const FEATURE = 'agents/pod/feature';
const MANIFEST = 'build.zig.zon';
const textOf = (result: { output?: unknown[] }) => (result.output?.[0] as { text: string }).text;

const dependency = (name: string, hash: string) => `        .${name} = .{\n            .url = "https://example.com/${name}.tar.gz",\n            .hash = "${hash}",\n        },\n`;
const zon = (...entries: string[]) => `.{\n    .name = .app,\n    .version = "0.0.1",\n    .dependencies = .{\n${entries.join('')}    },\n    .paths = .{""},\n}\n`;

async function project(onMain: string | undefined, local: string | undefined) {
  const root = mkdtempSync(join(tmpdir(), 'zig-gates-'));
  const remote = join(root, 'remote.git');
  const work = join(root, 'work');
  await runGit('pod', root, ['init', '--bare', '--initial-branch=main', remote]);
  await runGit('pod', root, ['clone', remote, work]);
  const git = (args: string[]) => runGit('pod', work, args);
  await git(['checkout', '-B', 'main']);
  writeFileSync(join(work, 'a.txt'), 'a');
  if (onMain !== undefined) writeFileSync(join(work, MANIFEST), onMain);
  await git(['add', '--all']);
  await git(['commit', '--message', 'chore: first']);
  await git(['push', 'origin', 'HEAD']);
  await git(['checkout', '-b', FEATURE]);
  await git(['push', 'origin', 'HEAD']);
  if (local !== undefined) writeFileSync(join(work, MANIFEST), local);
  return { git };
}

const BUILD = 'const exe = b.addExecutable(.{}); const t = b.step("test", "Run tests");';

test('a skeleton with a port 8080 entry and a test step is accepted', () => {
  const files = [{ path: 'src/main.zig', content: 'const port = 8080;' }, { path: 'build.zig', content: BUILD }];
  assert.equal(skeletonProblem(files), undefined);
});

test('a skeleton that breaks the Zig rules is refused with the fix', () => {
  const problem = (path: string, content: string) => skeletonProblem([{ path, content }]);
  assert.match(problem('src/main.zig', 'const port = 3000;') ?? '', /src\/main\.zig must listen on port 8080/);
  assert.match(problem('build.zig', 'b.addExecutable') ?? '', /build\.zig.*b\.step\("test"/);
  assert.match(problem('build.zig', 'b.step("test", "x")') ?? '', /build\.zig.*addExecutable/);
});

test('build.zig.zon needs the fingerprint Zig derives from the package name', () => {
  const problem = (content: string) => skeletonProblem([{ path: 'build.zig.zon', content }]);
  assert.equal(problem('.{ .name = .work, .fingerprint = 0x534e68805b469531, .version = "0.1.0" }'), undefined);
  assert.match(problem('.{ .name = .work, .fingerprint = 0x9a1c7e5d5b469531 }') ?? '', /\.fingerprint = 0x534e68805b469531/);
  assert.match(problem('.{ .name = .work, .version = "0.1.0" }') ?? '', /\.fingerprint = 0x534e6880[0-9a-f]{8}\b/);
  assert.match(problem('.{ .name = .work, .fingerprint = 0x534e688000000000 }') ?? '', /\.fingerprint = 0x534e6880(?!00000000)[0-9a-f]{8}\b/);
  assert.match(problem('.{ .version = "0.1.0" }') ?? '', /package name/);
});

test('a brief naming a start command is refused, an ordinary one is not', () => {
  const fields = { feature: 'greet', objective: 'Greet.', interface: 'GET /hello', boundaries: 'No auth.', acceptance: ['Says hello'], dependsOn: [], scope: 'S', reviews: ['code'] };
  for (const command of ['zig build run', 'zig-out/bin/app']) {
    const rendered = renderBrief({ ...fields, projectFacts: [`Run it with ${command}`] });
    assert.match('error' in rendered ? rendered.error : '', /factory starts the app/, command);
  }
  assert.ok('brief' in renderBrief({ ...fields, projectFacts: ['Zig is installed by the factory'] }));
});

test('a changed hash of an existing multi-line dependency is refused naming it', async () => {
  const { git } = await project(zon(dependency('left', '1220aa')), zon(dependency('left', '1220bb')));
  const result = await pushBranch(git, 'feat: bump');
  assert.equal(result.isError, true);
  assert.match(textOf(result), /dependency left changed/);
});

test('a push that adds a dependency succeeds and lists it', async () => {
  const { git } = await project(zon(dependency('left', '1220aa')), zon(dependency('left', '1220aa'), dependency('right', '1220cc')));
  const result = await pushBranch(git, 'feat: add right');
  assert.notEqual(result.isError, true);
  assert.match(textOf(result), /Added dependencies: right$/m);
});

test('an unparseable build.zig.zon is refused naming the file', async () => {
  const { git } = await project(zon(dependency('left', '1220aa')), '.{ .dependencies = .{ .left = .{ .hash = "x" ');
  const result = await pushBranch(git, 'feat: break');
  assert.equal(result.isError, true);
  assert.match(textOf(result), /build\.zig\.zon cannot be parsed/);
});

test('a project without build.zig.zon has no dependencies', async () => {
  const { git } = await project(undefined, undefined);
  const result = await pushBranch(git, 'feat: nothing');
  assert.notEqual(result.isError, true);
});

test('the parser reads one-line entries, quoted names, path dependencies and comments', () => {
  const text = `.{ .dependencies = .{ .a = .{ .url = "u", .hash = "h1" }, // .b = .{ .hash = "no" },\n .@"c-d" = .{ .path = "../c" }, }, }`;
  assert.deepEqual(parseDependencies(text), { a: 'h1', 'c-d': undefined });
  assert.deepEqual(parseDependencies('.{ .name = .app }'), {});
  assert.deepEqual(parseDependencies('.{ .dependencies = .{}, }'), {});
});

test('the parser rejects malformed dependencies', () => {
  assert.throws(() => parseDependencies('.{ .dependencies = .{ .a = .{ .hash = "h" }'));
  assert.throws(() => parseDependencies('.{ .dependencies = .{ garbage } }'));
  assert.throws(() => parseDependencies('.{ .dependencies = 5 }'));
});
