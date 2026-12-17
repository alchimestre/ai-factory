import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, normalize, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');

function specifiers(src: string): string[] {
  const out: string[] = [];
  const re = /(?:\bfrom\s*|\bimport\s*\(\s*|\bimport\s+)['"]([^'"]+)['"]/g;
  for (const m of src.matchAll(re)) {
    if (m[1].startsWith('./') || m[1].startsWith('../')) out.push(m[1]);
  }
  return out;
}

function resolveModule(fromFile: string, spec: string): string {
  const base = resolve(dirname(join(root, fromFile)), spec);
  const candidates = [base, `${base}.ts`, join(base, 'index.ts')];
  const hit = candidates.find((c) => existsSync(c) && /\.\w+$/.test(c));
  return relative(root, hit ?? base);
}

export function collectModules(entry: string, read: (p: string) => string = (p) => readFileSync(join(root, p), 'utf8')): string[] {
  const seen = new Set<string>();
  const walk = (file: string): void => {
    if (seen.has(file)) return;
    seen.add(file);
    for (const spec of specifiers(read(file))) walk(resolveModule(file, spec));
  };
  walk(entry);
  return [...seen];
}

function copySources(dockerfile: string): string[] {
  const out: string[] = [];
  const joined = dockerfile.replace(/\\\n/g, ' ');
  for (const line of joined.split('\n')) {
    const m = line.match(/^\s*COPY\s+(.*)$/i);
    if (!m) continue;
    const parts = m[1].trim().split(/\s+/);
    if (parts.some((p) => p.startsWith('--from='))) continue;
    const args = parts.filter((p) => !p.startsWith('--'));
    out.push(...args.slice(0, -1));
  }
  return out;
}

function globToRegExp(glob: string): RegExp {
  const esc = normalize(glob).replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '[^/]*');
  return new RegExp(`^${esc}(/.*)?$`);
}

export function missingModules(dockerfile: string, modules: string[]): string[] {
  const patterns = copySources(dockerfile).map(globToRegExp);
  return modules.filter((m) => !patterns.some((p) => p.test(m)));
}

test('agent image copies every module deploy/git-host.ts imports transitively', () => {
  const modules = collectModules('deploy/git-host.ts');
  const missing = missingModules(readFileSync(join(root, 'agent/Dockerfile'), 'utf8'), modules);
  assert.deepEqual(missing, [], `Dockerfile does not COPY: ${missing.join(', ')}`);
});

test('coverage check names a transitively imported module missing from COPY lines', () => {
  const files: Record<string, string> = {
    'deploy/git-host.ts': "import { a } from './mid.ts';\n",
    'deploy/mid.ts': "export * from './hooks.ts';\nconst x = import('../lib/dyn.ts');\n",
    'deploy/hooks.ts': "import { join } from 'node:path';\n",
    'lib/dyn.ts': '',
  };
  const modules = collectModules('deploy/git-host.ts', (p) => files[p]);
  assert.deepEqual(modules.sort(), ['deploy/git-host.ts', 'deploy/hooks.ts', 'deploy/mid.ts', 'lib/dyn.ts']);
  const docker = 'FROM x\nCOPY deploy/git-host.ts deploy/mid.ts deploy/\nCOPY --from=b lib/dyn.ts lib/\nCOPY lib lib\n';
  assert.deepEqual(missingModules(docker, modules), ['deploy/hooks.ts']);
});

function installsGitDaemon(dockerfile: string): boolean {
  return /apk add[^\n]*\bgit\b[^\n]*\bgit-daemon\b/.test(dockerfile.replace(/\\\n/g, ' '));
}

test('agent image installs git-daemon beside git', () => {
  assert.ok(installsGitDaemon(readFileSync(join(root, 'agent/Dockerfile'), 'utf8')));
});

test('image check fails on a Dockerfile copy without git-daemon', () => {
  const original = readFileSync(join(root, 'agent/Dockerfile'), 'utf8');
  const dir = mkdtempSync(join(tmpdir(), 'dockerfile-'));
  try {
    const copy = join(dir, 'Dockerfile');
    writeFileSync(copy, original.replace(/\s*\bgit-daemon\b/g, ''));
    assert.equal(installsGitDaemon(readFileSync(copy, 'utf8')), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
