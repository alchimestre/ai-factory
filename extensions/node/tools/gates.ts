import type { Gates, PushCheck, PushContext } from '../../../agent/gates.ts';

const FACTORY_PORT = '8080';
const MANIFEST = 'package.json';
const START_COMMAND = /\b(?:npm|yarn|pnpm|bun)\s+start\b|\bnode\s+\S+\.(?:m?js|ts)\b/i;
const GUTTED_TEST_SCRIPT = /^\s*(exit\s+0|true|echo\b|:)/;

type Manifest = { scripts?: Record<string, unknown>; dependencies?: Record<string, string>; devDependencies?: Record<string, string> };

export const gates: Gates = {
  skeletonFile,
  brief: (brief) => {
    const startCommand = brief.match(START_COMMAND);
    return startCommand ? `The brief names the start command "${startCommand[0]}": the factory starts the app; remove it.` : undefined;
  },
  push,
};

// The shared files the planner prompt describes: server.js listens on the factory port, package.json has a test script and no start script.
function skeletonFile(path: string, content: string): string | undefined {
  if (path === 'server.js' && !content.includes(FACTORY_PORT)) return `server.js must listen on port ${FACTORY_PORT}`;
  if (path !== MANIFEST) return undefined;
  let manifest: Manifest;
  try {
    manifest = JSON.parse(content) as Manifest;
  } catch {
    return 'package.json is not valid JSON';
  }
  const scripts = manifest?.scripts ?? {};
  if (typeof scripts.test !== 'string' || scripts.test.trim() === '') return 'package.json needs a scripts.test that discovers every feature\'s tests';
  if ('start' in scripts) return 'package.json must not have a scripts.start';
  return undefined;
}

// Refuses a changed or gutted test script and a changed version of an existing dependency; notes the packages the branch adds.
async function push({ show, base, integration }: PushContext): Promise<PushCheck> {
  const read = async (spec: string) => {
    const text = await show(spec);
    return text === undefined ? undefined : (JSON.parse(text) as Manifest);
  };
  const staged = await read(`:${MANIFEST}`);
  const problems: string[] = [];
  const baseScript = (await read(`${base}:${MANIFEST}`))?.scripts?.test;
  const script = staged?.scripts?.test;
  if (typeof baseScript === 'string' && script !== baseScript) problems.push('scripts.test in package.json changed; restore it and add tests instead');
  if (typeof script === 'string' && GUTTED_TEST_SCRIPT.test(script)) problems.push('scripts.test in package.json runs no tests');
  const mine = dependenciesOf(staged);
  const theirs = dependenciesOf(await read(`${integration}:${MANIFEST}`));
  const changed = Object.keys(mine).filter((name) => name in theirs && theirs[name] !== mine[name]);
  if (changed.length) {
    const list = changed.map((name) => `${name} (${theirs[name]} on integration, ${mine[name]} here)`).join(', ');
    problems.push(`the version of an existing dependency changed: ${list}; restore the integration version in package.json`);
  }
  const names = Object.keys(mine).filter((name) => !(name in theirs));
  const added = names.map((name) => `${name}@${mine[name]}`);
  return { problems, notes: added.length ? [`Added dependencies: ${added.join(', ')}`] : [], added: names };
}

function dependenciesOf(manifest: Manifest | undefined): Record<string, string> {
  return { ...manifest?.dependencies, ...manifest?.devDependencies };
}
