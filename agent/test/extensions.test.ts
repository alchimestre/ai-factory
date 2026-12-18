import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { extensionTools } from '../extensions.ts';
import { pathToFileURL } from 'node:url';
import { briefProblem, skeletonFileProblem, type Gates } from '../gates.ts';

test('tools load per extension directory, for their roles only, without the ConfigMap mount\'s shadow copies', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'extensions-'));
  mkdirSync(join(dir, 'go', '..data'), { recursive: true });
  writeFileSync(join(dir, 'go', 'lint.ts'), 'export const roles = ["coder"];\nexport default ({ podName }) => ({ name: `lint-${podName}` });\n');
  writeFileSync(join(dir, 'go', 'vet.ts'), 'export default () => ({ name: "vet" });\n');
  writeFileSync(join(dir, 'go', '..data', 'vet.ts'), 'export default () => ({ name: "shadow" });\n');
  const coder = await extensionTools(dir, { role: 'coder', podName: 'coder-0' });
  assert.deepEqual(coder.map(({ extension }) => extension.name), ['lint-coder-0', 'vet']);
  const planner = await extensionTools(dir, { role: 'planner', podName: 'planner-0' });
  assert.deepEqual(planner.map(({ extension }) => extension.name), ['vet']);
  assert.deepEqual(await extensionTools(join(dir, 'missing'), { role: 'coder', podName: 'coder-0' }), []);
});

test('a module exporting gates registers them in every role and adds no tool; one with neither export is refused', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'extensions-'));
  mkdirSync(join(dir, 'go'));
  writeFileSync(join(dir, 'go', 'gates.ts'), 'export const roles = ["coder"];\nexport const gates = { skeletonFile: (path) => (path === "go.mod" ? "go.mod needs a module line" : undefined) };\n');
  assert.deepEqual(await extensionTools(dir, { role: 'planner', podName: 'planner-0' }), []);
  assert.equal(skeletonFileProblem('go.mod', ''), 'go.mod needs a module line');
  writeFileSync(join(dir, 'go', 'empty.ts'), 'export const roles = [];\n');
  await assert.rejects(extensionTools(dir, { role: 'coder', podName: 'coder-0' }), /no default export function and no gates/);
});

test('every language extension copied away from the repository loads and runs the shared gates', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ext-copied-'));
  const languages = ['go', 'node', 'python', 'rust', 'zig'];
  for (const language of languages) {
    mkdirSync(join(dir, language));
    writeFileSync(join(dir, language, 'gates.ts'), readFileSync(new URL(`../../extensions/${language}/tools/gates.ts`, import.meta.url), 'utf8'));
  }
  await extensionTools(dir, { role: 'coder', podName: 'coder-0' });
  for (const language of languages) {
    const { gates } = (await import(pathToFileURL(join(dir, language, 'gates.ts')).href)) as { gates: Gates };
    assert.equal(gates.brief?.('A brief naming no command.'), undefined, `${language} runs the shared brief check`);
  }
  assert.match(briefProblem('Run it with npm start.') ?? '', /start command/);
});
