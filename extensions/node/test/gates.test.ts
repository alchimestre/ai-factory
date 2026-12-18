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
const manifest = (fields: object) => JSON.stringify(fields);
const textOf = (result: { output?: unknown[] }) => (result.output?.[0] as { text: string }).text;

// A working copy on a feature branch; `onMain` is the package.json pushed to main first, `local` the pending one.
async function project(onMain: object | undefined, local: object | undefined) {
  const root = mkdtempSync(join(tmpdir(), 'node-gates-'));
  const remote = join(root, 'remote.git');
  const work = join(root, 'work');
  await runGit('pod', root, ['init', '--bare', '--initial-branch=main', remote]);
  await runGit('pod', root, ['clone', remote, work]);
  const git = (args: string[]) => runGit('pod', work, args);
  await git(['checkout', '-B', 'main']);
  writeFileSync(join(work, 'a.txt'), 'a');
  if (onMain) writeFileSync(join(work, 'package.json'), manifest(onMain));
  await git(['add', '--all']);
  await git(['commit', '--message', 'chore: first']);
  await git(['push', 'origin', 'HEAD']);
  await git(['checkout', '-b', FEATURE]);
  await git(['push', 'origin', 'HEAD']);
  if (local) writeFileSync(join(work, 'package.json'), manifest(local));
  return { remote, git };
}

test('a skeleton with a loader on 8080 and a test script is accepted', () => {
  const files = [{ path: 'server.js', content: 'require("http").createServer().listen(8080);' }, { path: 'package.json', content: manifest({ scripts: { test: 'node --test' } }) }];
  assert.equal(skeletonProblem(files), undefined);
});

test('a skeleton that breaks the Node rules is refused', () => {
  const problem = (path: string, content: string) => skeletonProblem([{ path, content }]);
  assert.match(problem('server.js', 'listen(3000)') ?? '', /port 8080/);
  assert.match(problem('package.json', '{') ?? '', /not valid JSON/);
  assert.match(problem('package.json', manifest({ scripts: {} })) ?? '', /scripts\.test/);
  assert.match(problem('package.json', manifest({ scripts: { test: 'node --test', start: 'node server.js' } })) ?? '', /scripts\.start/);
});

test('a brief naming a start command is refused, an ordinary one is not', () => {
  const fields = { feature: 'greet', objective: 'Greet.', interface: 'GET /hello', boundaries: 'No auth.', acceptance: ['Says hello'], dependsOn: [], scope: 'S', reviews: ['code'] };
  for (const command of ['npm start', 'node server.js', 'yarn start']) {
    const rendered = renderBrief({ ...fields, projectFacts: [`Run it with ${command}`] });
    assert.match('error' in rendered ? rendered.error : '', /start command/, command);
  }
  assert.ok('brief' in renderBrief({ ...fields, projectFacts: ['Node modules are installed by the factory'] }));
});

test('a changed or gutted test script is refused', async () => {
  const { git } = await project({ scripts: { test: 'node --test' } }, { scripts: { test: 'exit 0' } });
  const result = await pushBranch(git, 'feat: change');
  assert.equal(result.isError, true);
  assert.match(textOf(result), /scripts\.test in package\.json changed/);
  assert.match(textOf(result), /runs no tests/);
});

test('a deleted package.json counts as a changed test script', async () => {
  const { git } = await project({ scripts: { test: 'node --test' } }, undefined);
  await git(['rm', '--quiet', 'package.json']);
  assert.match(textOf(await pushBranch(git, 'feat: drop manifest')), /scripts\.test in package\.json changed/);
});

test('a push that changes an existing dependency version is refused and pushes nothing', async () => {
  const { remote, git } = await project({ dependencies: { left: '1.0.0' } }, { dependencies: { left: '2.0.0' } });
  const head = await git(['rev-parse', 'HEAD']);
  const remoteBefore = await runGit('pod', remote, ['rev-parse', FEATURE]);
  const result = await pushBranch(git, 'feat: bump');
  assert.equal(result.isError, true);
  assert.match(textOf(result), /left \(1\.0\.0 on integration, 2\.0\.0 here\)/);
  assert.equal(result.control, undefined);
  assert.equal(await git(['rev-parse', 'HEAD']), head);
  assert.equal(await runGit('pod', remote, ['rev-parse', FEATURE]), remoteBefore);
});

test('a push that adds a dependency succeeds and lists it', async () => {
  const { git } = await project({ dependencies: { left: '1.0.0' } }, { dependencies: { left: '1.0.0' }, devDependencies: { right: '^3.1.0' } });
  const result = await pushBranch(git, 'feat: add right');
  assert.notEqual(result.isError, true);
  assert.match(textOf(result), /Added dependencies: right@\^3\.1\.0/);
});

test('a push that adds a dependency the brief does not name is refused and pushes nothing', async () => {
  const { remote, git } = await project({ dependencies: { left: '1.0.0' } }, { dependencies: { left: '1.0.0', right: '3.1.0' } });
  const remoteBefore = await runGit('pod', remote, ['rev-parse', FEATURE]);
  const result = await pushBranch(git, 'feat: add right', 'Build the list page with left. Add no other package.');
  assert.equal(result.isError, true);
  assert.match(textOf(result), /adds the dependency right, which the brief does not name; drop it/);
  assert.equal(result.control, undefined);
  assert.equal(await runGit('pod', remote, ['rev-parse', FEATURE]), remoteBefore);
});

test('a push that adds a dependency the brief names succeeds', async () => {
  const { git } = await project({ dependencies: { left: '1.0.0' } }, { dependencies: { left: '1.0.0', right: '3.1.0' } });
  const result = await pushBranch(git, 'feat: add right', 'Render the page with the `right` package.');
  assert.notEqual(result.isError, true);
  assert.deepEqual(result.control, { terminate: true });
});

test('a brief that mentions a dependency only inside another word does not name it', async () => {
  const { git } = await project({ dependencies: {} }, { dependencies: { a: '1.0.0' } });
  const result = await pushBranch(git, 'feat: add a', 'Build the left-aligned table.');
  assert.equal(result.isError, true);
  assert.match(textOf(result), /adds the dependency a,/);
});

test('a package.json added on the feature branch counts every package as added', async () => {
  const { git } = await project(undefined, { dependencies: { a: '1.0.0', b: '2.0.0' } });
  const result = await pushBranch(git, 'feat: manifest');
  assert.notEqual(result.isError, true);
  assert.match(textOf(result), /Added dependencies: a@1\.0\.0, b@2\.0\.0/);
});
