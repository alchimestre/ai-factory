import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { extensionTools } from '../extensions.ts';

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
