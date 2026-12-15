import assert from 'node:assert/strict';
import { test } from 'node:test';

Object.assign(process.env, { FACTORY_NAME: 't', ORCHESTRATOR: 'orchestrator', OBSERVERS: 'obs', CODE_REPO_DIR: '/nonexistent', FETCH_IMAGE: 'fetch', BUILD_IMAGE: 'build', BUILD_COMMAND: 'true', RUN_COMMAND: 'true' });
delete process.env.MUTATION_COMMAND;
const { sandboxes, start, destroy } = (await import('../docker.ts')).testing;

test('a factory with no mutation command fetches no base commit, and its build script carries no comparison', async () => {
  const archived: string[] = [];
  const docker: string[][] = [];
  const deps = {
    docker: async (args: string[]) => (docker.push(args), { code: 0, output: '' }),
    archive: (sha: string) => (archived.push(sha), { stdout: null, exit: Promise.resolve({ code: 0, output: '' }) }),
  };
  const [, body] = start('a'.repeat(40), 'obs', deps, undefined, 'b'.repeat(40));
  const { id } = body as { id: string };
  for (let i = 0; i < 1_000 && !docker.some((args) => args.some((arg) => arg.endsWith('-build'))); i++) await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(archived, ['a'.repeat(40)]);
  const build = docker.find((args) => args.some((arg) => arg.endsWith('-build'))) ?? [];
  assert.doesNotMatch(build.at(-1) ?? '', /changed-files/);
  await destroy(id, deps);
  assert.equal(sandboxes.has(id), false);
});
