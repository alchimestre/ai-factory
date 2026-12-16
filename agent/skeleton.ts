import { skeletonFileProblem } from './gates.ts';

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
    const problem = skeletonFileProblem(path, content);
    if (problem) return problem;
  }
  return undefined;
}
