import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const dir = mkdtempSync(join(tmpdir(), 'launcher-overrides-'));
const overridesFile = join(dir, 'project-sandbox.json');
Object.assign(process.env, {
  FACTORY_NAME: 't',
  ORCHESTRATOR: 'orchestrator',
  OBSERVERS: 'obs',
  CODE_REPO_DIR: join(dir, 'code.git'),
  FETCH_IMAGE: 'fetch',
  BUILD_IMAGE: 'factory-image',
  BUILD_COMMAND: 'factory-build',
  RUN_COMMAND: 'factory-run',
});
delete process.env.RUN_IMAGE;
const { sandboxes, start, destroy } = (await import('../docker.ts')).testing;
const { buildScript, runScript } = await import('../sandbox.ts');

type Exit = { code: number; output: string };
let calls: string[][] = [];
const deps = {
  docker: async (args: string[]): Promise<Exit> => {
    calls.push(args);
    return { code: 0, output: args[0] === 'inspect' ? 'false 0' : '' };
  },
  archive: () => ({ stdout: null, exit: Promise.resolve({ code: 0, output: '' }) }),
};

async function appRun(letter: string): Promise<{ build: string[]; app: string[] }> {
  calls = [];
  const [, body] = start(letter.repeat(40), 'obs', deps);
  const id = (body as { id: string }).id;
  for (let i = 0; i < 1_000 && !calls.some((args) => args.includes('--detach')); i++) await new Promise((resolve) => setImmediate(resolve));
  const build = calls.find((args) => args[0] === 'run' && args.some((arg) => arg.endsWith('-build')));
  const app = calls.find((args) => args.includes('--detach'));
  assert.ok(build && app, 'build and app containers were not started');
  await destroy(id, deps);
  assert.equal(sandboxes.has(id), false);
  return { build, app };
}

test('without an overrides file the sandbox uses the factory settings', async () => {
  const { build, app } = await appRun('a');
  assert.ok(build.includes('factory-image'));
  assert.equal(build.at(-1), buildScript({ buildCommand: 'factory-build' }));
  assert.ok(app.includes('factory-image'));
  assert.equal(app.at(-1), runScript({ runCommand: 'factory-run' }));
});

test('an override of buildImage alone changes the images and keeps the factory commands, read fresh each time', async () => {
  writeFileSync(overridesFile, '{"buildImage":"project-image"}');
  const { build, app } = await appRun('b');
  assert.ok(build.includes('project-image'));
  assert.equal(build.at(-1), buildScript({ buildCommand: 'factory-build' }));
  assert.ok(app.includes('project-image'));
  assert.equal(app.at(-1), runScript({ runCommand: 'factory-run' }));
  rmSync(overridesFile);
  const after = await appRun('c');
  assert.ok(after.build.includes('factory-image'));
});
