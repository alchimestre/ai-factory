import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

const VIEWER_DIR = new URL('../', import.meta.url);
const RELATIVE_IMPORT = /^import[^'"]*['"](\.{1,2}\/[^'"]+)['"]/gm;

// The cluster viewer runs from a flat ConfigMap of the files kustomization.yaml lists; a module outside it crashes the pod.
test('every module the viewer server imports ships in its ConfigMap', () => {
  const listed = readFileSync(new URL('kustomization.yaml', VIEWER_DIR), 'utf8').match(/files: \[([^\]]*)\]/)?.[1].split(',').map((file) => file.trim()) ?? [];
  const pending = ['server.ts'];
  const seen = new Set<string>();
  while (pending.length) {
    const file = pending.pop() as string;
    if (seen.has(file)) continue;
    seen.add(file);
    assert.ok(listed.includes(file), `${file} is imported but not in viewer-code`);
    for (const [, specifier] of readFileSync(new URL(file, VIEWER_DIR), 'utf8').matchAll(RELATIVE_IMPORT)) {
      assert.ok(specifier.startsWith('./'), `${file} imports ${specifier} from outside viewer/`);
      pending.push(specifier.slice('./'.length));
    }
  }
});
