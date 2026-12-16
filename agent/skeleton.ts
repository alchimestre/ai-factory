export type SkeletonFile = { path: string; content: string };
export const MAX_SKELETON_FILES = 10;
export const RELATIVE_PATH = /^(?![\\/])(?![\s\S]*(?:^|[\\/])\.\.(?:[\\/]|$))[\s\S]+$/;

// The subject of the commit that installs the skeleton files on integration.
export const SKELETON_COMMIT_SUBJECT = 'chore: shared skeleton';

// The fix to make when `files` is not a valid skeleton, else undefined. One rule for the planner tool, the orchestrator and the integrator.
export function skeletonProblem(files: unknown): string | undefined {
  if (!Array.isArray(files) || files.length < 1 || files.length > MAX_SKELETON_FILES) return `give 1 to ${MAX_SKELETON_FILES} files`;
  const seen = new Set<string>();
  for (const file of files as unknown[]) {
    const { path, content } = (file ?? {}) as { path?: unknown; content?: unknown };
    if (typeof path !== 'string' || typeof content !== 'string') return 'each file needs a string path and a string content';
    const segments = path.split(/[\\/]/);
    if (!RELATIVE_PATH.test(path) || path.includes('\0')) return 'path must be relative without ..';
    if (segments.includes('') || segments.includes('.')) return 'path must be a plain relative file path, without empty or . segments';
    if (segments.includes('.git')) return 'path must not be inside .git';
    if (seen.has(path)) return `path ${path} is given twice`;
    seen.add(path);
    const problem = contentProblem(path, content);
    if (problem) return problem;
  }
  return undefined;
}

const FACTORY_PORT = '8080';

// The shared files the planner prompt describes: server.js listens on the factory port, package.json has a test script and no start script.
function contentProblem(path: string, content: string): string | undefined {
  if (path === 'server.js' && !content.includes(FACTORY_PORT)) return `server.js must listen on port ${FACTORY_PORT}`;
  if (path !== 'package.json') return undefined;
  let manifest: unknown;
  try {
    manifest = JSON.parse(content);
  } catch {
    return 'package.json is not valid JSON';
  }
  const scripts = manifest && typeof manifest === 'object' && 'scripts' in manifest && manifest.scripts && typeof manifest.scripts === 'object' ? manifest.scripts : {};
  if (!('test' in scripts) || typeof scripts.test !== 'string' || scripts.test.trim() === '') return 'package.json needs a scripts.test that discovers every feature\'s tests';
  if ('start' in scripts) return 'package.json must not have a scripts.start';
  return undefined;
}
