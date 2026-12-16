import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { extensionTools } from '../extensions.ts';
import { skeletonFileProblem } from '../gates.ts';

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
