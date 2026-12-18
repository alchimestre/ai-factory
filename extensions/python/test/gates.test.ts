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
const MANIFEST = 'requirements.txt';
const textOf = (result: { output?: unknown[] }) => (result.output?.[0] as { text: string }).text;

// A working copy on a feature branch; `onMain` is the requirements.txt pushed to main first, `local` the pending one.
async function project(onMain: string | undefined, local: string | undefined) {
  const root = mkdtempSync(join(tmpdir(), 'python-gates-'));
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

test('a skeleton on 8080 with a fully pinned requirements.txt is accepted', () => {
  const files = [{ path: 'app.py', content: 'HTTPServer(("", 8080), H)' }, { path: MANIFEST, content: '# web\nFlask==3.0.0\n\nrequests[socks]==2.32.0 ; python_version > "3"  # http\n' }];
  assert.equal(skeletonProblem(files), undefined);
});

test('a skeleton that breaks the Python rules is refused', () => {
  const problem = (path: string, content: string) => skeletonProblem([{ path, content }]);
  assert.match(problem('app.py', 'serve(3000)') ?? '', /port 8080/);
  const unpinned = problem(MANIFEST, 'flask==3.0.0\nflask-cors\nrequests>=2\n') ?? '';
  assert.match(unpinned, /"flask-cors" is not pinned/);
  assert.doesNotMatch(unpinned, /requests/);
});

test('a brief naming a start command is refused, an ordinary one is not', () => {
  const fields = { feature: 'greet', objective: 'Greet.', interface: 'GET /hello', boundaries: 'No auth.', acceptance: ['Says hello'], dependsOn: [], scope: 'S', reviews: ['code'] };
  for (const command of ['uvicorn app:app', 'gunicorn app:app', 'flask run', 'python app.py', 'python3 main.py', '.venv/bin/python']) {
    const rendered = renderBrief({ ...fields, projectFacts: [`Run it with ${command}`] });
    assert.match('error' in rendered ? rendered.error : '', /start command/, command);
  }
  assert.ok('brief' in renderBrief({ ...fields, projectFacts: ['Python packages are installed by the factory'] }));
});

test('a push that changes a requirement version is refused, whatever the name spelling', async () => {
  const { git } = await project('Flask==3.0.0\nmy_pkg==1.0\n', 'flask==3.1.0\nMy.Pkg==1.0\n');
  const result = await pushBranch(git, 'feat: bump');
  assert.equal(result.isError, true);
  assert.match(textOf(result), /flask changed \(3\.0\.0 on integration, 3\.1\.0 here\)/);
  assert.doesNotMatch(textOf(result), /My\.Pkg changed/);
});

test('a push that adds pinned requirements succeeds and lists them', async () => {
  const { git } = await project('flask==3.0.0\n', 'flask==3.0.0\nrequests==2.32.0\n');
  const result = await pushBranch(git, 'feat: add requests');
  assert.notEqual(result.isError, true);
  assert.match(textOf(result), /Added dependencies: requests==2\.32\.0/);
});

test('a requirements.txt added on the feature branch counts every package as added', async () => {
  const { git } = await project(undefined, 'a==1\nb==2\n');
  const result = await pushBranch(git, 'feat: manifest');
  assert.notEqual(result.isError, true);
  assert.match(textOf(result), /Added dependencies: a==1, b==2/);
});

test('a push that adds an unpinned line is refused', async () => {
  const { git } = await project('flask==3.0.0\n', 'flask==3.0.0\nrequests>=2\n');
  const result = await pushBranch(git, 'feat: loose');
  assert.equal(result.isError, true);
  assert.match(textOf(result), /"requests>=2" is not pinned/);
});

test('a malformed requirements.txt is refused by name', async () => {
  const { git } = await project('flask==3.0.0\n', 'flask==3.0.0\n!!garbage\n');
  const result = await pushBranch(git, 'feat: garbage');
  assert.equal(result.isError, true);
  assert.match(textOf(result), /requirements\.txt has a line that cannot be read: "!!garbage"/);
});
