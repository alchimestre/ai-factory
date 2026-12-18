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
const HEAD = 'module example.com/app\n\ngo 1.22\n';
const textOf = (result: { output?: unknown[] }) => (result.output?.[0] as { text: string }).text;

// A working copy on a feature branch; `onMain` is the go.mod pushed to main first, `local` the pending one.
async function project(onMain: string | undefined, local: string | undefined) {
  const root = mkdtempSync(join(tmpdir(), 'go-gates-'));
  const remote = join(root, 'remote.git');
  const work = join(root, 'work');
  await runGit('pod', root, ['init', '--bare', '--initial-branch=main', remote]);
  await runGit('pod', root, ['clone', remote, work]);
  const git = (args: string[]) => runGit('pod', work, args);
  await git(['checkout', '-B', 'main']);
  writeFileSync(join(work, 'a.txt'), 'a');
  if (onMain !== undefined) writeFileSync(join(work, 'go.mod'), onMain);
  await git(['add', '--all']);
  await git(['commit', '--message', 'chore: first']);
  await git(['push', 'origin', 'HEAD']);
  await git(['checkout', '-b', FEATURE]);
  await git(['push', 'origin', 'HEAD']);
  if (local !== undefined) writeFileSync(join(work, 'go.mod'), local);
  return { remote, git };
}

test('a skeleton with main.go on 8080 and a complete go.mod is accepted', () => {
  const files = [{ path: 'main.go', content: 'package main\n\nfunc main() { http.ListenAndServe(":8080", mux) }' }, { path: 'go.mod', content: HEAD }];
  assert.equal(skeletonProblem(files), undefined);
});

test('a skeleton that breaks the Go rules is refused, naming the file', () => {
  const problem = (path: string, content: string) => skeletonProblem([{ path, content }]);
  assert.match(problem('main.go', 'package main\nlisten(3000)') ?? '', /main\.go must listen on port 8080/);
  assert.match(problem('main.go', 'package app\n8080') ?? '', /main\.go must declare package main/);
  assert.match(problem('go.mod', 'module x\n') ?? '', /go\.mod needs a "go/);
  assert.match(problem('go.mod', 'go 1.22\n') ?? '', /go\.mod needs a "module/);
});

test('a brief naming a start command is refused, an ordinary one is not', () => {
  const fields = { feature: 'greet', objective: 'Greet.', interface: 'GET /hello', boundaries: 'No auth.', acceptance: ['Says hello'], dependsOn: [], scope: 'S', reviews: ['code'] };
  for (const command of ['go run .', './.factory-app', 'go build -o app']) {
    const rendered = renderBrief({ ...fields, projectFacts: [`Run it with ${command}`] });
    assert.match('error' in rendered ? rendered.error : '', /factory builds and starts the app/, command);
  }
  assert.ok('brief' in renderBrief({ ...fields, projectFacts: ['Modules are downloaded by the factory'] }));
});

test('a push that changes a version inside a require block is refused', async () => {
  const base = `${HEAD}\nrequire (\n\tgithub.com/a/b v1.0.0\n\tgithub.com/c/d v0.1.0 // indirect\n)\n`;
  const { git } = await project(base, base.replace('v1.0.0', 'v1.2.0').replace('v0.1.0', 'v0.2.0'));
  const result = await pushBranch(git, 'feat: bump');
  assert.equal(result.isError, true);
  assert.match(textOf(result), /github\.com\/a\/b changed \(v1\.0\.0 on integration, v1\.2\.0 here\)/);
  assert.match(textOf(result), /github\.com\/c\/d changed \(v0\.1\.0 on integration, v0\.2\.0 here\)/);
});

test('a push that adds modules succeeds and lists them', async () => {
  const base = `${HEAD}\nrequire github.com/a/b v1.0.0\n`;
  const { git } = await project(base, `${base}\nrequire (\n\tgithub.com/e/f v2.0.0 // indirect\n)\nrequire github.com/g/h v0.3.0\n`);
  const result = await pushBranch(git, 'feat: add');
  assert.notEqual(result.isError, true);
  assert.match(textOf(result), /Added dependencies: github\.com\/e\/f@v2\.0\.0, github\.com\/g\/h@v0\.3\.0/);
});

test('a go.mod added on the feature branch counts every module as added', async () => {
  const { git } = await project(undefined, `${HEAD}require github.com/a/b v1.0.0\n`);
  const result = await pushBranch(git, 'feat: manifest');
  assert.notEqual(result.isError, true);
  assert.match(textOf(result), /Added dependencies: github\.com\/a\/b@v1\.0\.0/);
});

test('a push that adds a replace directive is refused, an existing one is kept', async () => {
  const { git } = await project(HEAD, `${HEAD}replace github.com/a/b => ../b\n`);
  const result = await pushBranch(git, 'feat: replace');
  assert.equal(result.isError, true);
  assert.match(textOf(result), /adds a replace directive/);
  const kept = `${HEAD}replace (\n\tgithub.com/a/b => ../b\n)\n`;
  const same = await project(kept, `${kept}\n// note\n`);
  assert.notEqual((await pushBranch(same.git, 'feat: note')).isError, true);
});

test('a malformed go.mod is a refusal naming go.mod', async () => {
  for (const bad of [`${HEAD}require (\n\tgithub.com/a/b v1.0.0\n`, `${HEAD}require github.com/a/b\n`, `${HEAD}replace x y\n`]) {
    const { git } = await project(HEAD, bad);
    const result = await pushBranch(git, 'feat: broken');
    assert.equal(result.isError, true);
    assert.match(textOf(result), /go\.mod cannot be read/);
  }
});
