import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const runFile = promisify(execFile);
const MAX_MATCHES = 200;
const MAX_LINE_CHARS = 300;
const MAX_OUTPUT_BYTES = 256 * 1024 * 1024;
const GREP_TIMEOUT_MS = 120_000;

export type GrepResult = { text: string; isError?: boolean };

type Resolved = { ok: true; value: string } | { ok: false; error: { message: string } };

// Checks `path` first; a refused path is an error result and git is not run.
export async function grepChecked(
  cwd: string,
  pattern: string | undefined,
  path: string | undefined,
  resolve: (path: string) => Promise<Resolved>,
): Promise<GrepResult> {
  if (!pattern) return { text: 'pattern must not be empty', isError: true };
  const resolved = await resolve(path ?? '');
  if (!resolved.ok) return { text: resolved.error.message, isError: true };
  return grepWorkingCopy(cwd, pattern, resolved.value);
}

// `path` is already checked and normalized by resolveInWorkingCopy ("" searches the whole repository).
export async function grepWorkingCopy(cwd: string, pattern: string | undefined, path: string): Promise<GrepResult> {
  if (!pattern) return { text: 'pattern must not be empty', isError: true };
  const filter = path === '' ? [] : ['--', path];
  const args = ['--literal-pathspecs', 'grep', '-n', '-I', '--untracked', '-E', '-e', pattern, ...filter];
  try {
    const { stdout } = await runFile('git', args, { cwd, timeout: GREP_TIMEOUT_MS, maxBuffer: MAX_OUTPUT_BYTES });
    const lines = stdout.split('\n').filter((line) => line !== '');
    const shown = lines.slice(0, MAX_MATCHES).map((line) => line.slice(0, MAX_LINE_CHARS));
    if (lines.length > MAX_MATCHES) shown.push(`... ${lines.length - MAX_MATCHES} more matches left out`);
    return { text: shown.join('\n') };
  } catch (error) {
    const { code, stderr, message } = error as { code?: unknown; stderr?: string; message: string };
    if (code === 1) return { text: 'No matches.' };
    return { text: stderr?.trim() || message, isError: true };
  }
}
