import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export const JOURNEY_DIR = 'e2e';
const JOURNEY_NAME = /^[a-z0-9][a-z0-9-]{0,62}$/;

// The first line `Features: a, b` names features, which a run suffixes as it suffixes feature scenario sets; other lines stay as written.
export function suffixFeatures(text: string, suffix: string): string {
  const lines = text.split('\n');
  const match = /^Features:(.*?)(\r?)$/.exec(lines[0]);
  if (!match) return text;
  const names = match[1].split(',').map((name) => name.trim()).filter((name) => name !== '');
  lines[0] = `Features: ${names.map((name) => `${name}${suffix}`).join(', ')}${match[2]}`;
  return lines.join('\n');
}

function journeyNames(scenariosDir: string): string[] {
  const source = join(scenariosDir, JOURNEY_DIR);
  if (!existsSync(source)) return [];
  return readdirSync(source).filter((name) => JOURNEY_NAME.test(name) && statSync(join(source, name)).isDirectory());
}

// Removes every journey directory of e2eDir that is not in keep; returns the names removed.
export function pruneJourneys(e2eDir: string, keep: readonly string[]): string[] {
  if (!existsSync(e2eDir)) return [];
  const stale = readdirSync(e2eDir).filter((name) => !keep.includes(name) && statSync(join(e2eDir, name)).isDirectory());
  for (const name of stale) rmSync(join(e2eDir, name), { recursive: true, force: true });
  return stale;
}

type Git = (cwd: string, args: string[]) => string;

// Commits this run's scenarios to the scenarios repository in one commit: its journeys replace the earlier ones, its feature sets are added.
export function pushScenariosTo(repo: string, scenariosDir: string, suffix: string, git: Git): void {
  const work = mkdtempSync(join(tmpdir(), 'factory-scenarios-'));
  try {
    git(work, ['clone', '--quiet', repo, work]);
    pruneJourneys(join(work, JOURNEY_DIR), journeyNames(scenariosDir));
    copyJourneys(scenariosDir, work, suffix);
    for (const set of readdirSync(scenariosDir).filter((name) => name !== JOURNEY_DIR)) {
      const target = join(work, `${set}${suffix}`);
      mkdirSync(target, { recursive: true });
      for (const file of readdirSync(join(scenariosDir, set)).filter((name) => name.endsWith('.json'))) cpSync(join(scenariosDir, set, file), join(target, file));
    }
    git(work, ['add', '--all']);
    if (!git(work, ['status', '--porcelain'])) return;
    git(work, ['commit', '--quiet', '-m', `test: add scenarios${suffix}`]);
    git(work, ['push', '--quiet', 'origin', 'main']);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

// Copies scenarios/e2e/<journey>/ (features.txt and *.json only) to <work>/e2e/<journey>/; a name that is not a plain journey name is skipped.
export function copyJourneys(scenariosDir: string, work: string, suffix: string): void {
  const source = join(scenariosDir, JOURNEY_DIR);
  if (!existsSync(source)) return;
  for (const journey of readdirSync(source).filter((name) => JOURNEY_NAME.test(name) && statSync(join(source, name)).isDirectory())) {
    const target = join(work, JOURNEY_DIR, journey);
    mkdirSync(target, { recursive: true });
    for (const file of readdirSync(join(source, journey)).filter((name) => name === 'features.txt' || name.endsWith('.json'))) {
      if (file === 'features.txt') writeFileSync(join(target, file), suffixFeatures(readFileSync(join(source, journey, file), 'utf8'), suffix));
      else cpSync(join(source, journey, file), join(target, file));
    }
  }
}
