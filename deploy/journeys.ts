import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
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
