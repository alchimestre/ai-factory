import { execFile } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { isAbsolute, relative, sep } from 'node:path';
import { promisify } from 'node:util';
import type { Context } from '@earendil-works/chord/context';
import { defineExtension, defineTool, type ToolExecutionResult } from '@earendil-works/pi-durable';
import { err, FileError, type Result } from '@earendil-works/pi-durable/env';
import { NodeExecutionEnv } from '@earendil-works/pi-durable/env/node';
import { createEditTool, createReadTool, createWriteTool } from '@earendil-works/pi-durable/tools';
import { obj, opt, str } from '@earendil-works/pi-schema';

// One working copy per agent: an agent works on one feature at a time, and per-feature copies would fill the volume.
const WORK_DIR = '/data/work';
const TLS_DIR = '/tls';
export const INTEGRATION = 'integration';
export const FEATURE_PATTERN = /^[a-z0-9][a-z0-9-]{0,62}$/;
const GIT_TIMEOUT_MS = 120_000;
const GIT_MAX_OUTPUT_BYTES = 1_000_000;
const runFile = promisify(execFile);

export function coderExtension(podName: string, repoUrl: string) {
  const git = (cwd: string, args: string[]) => runGit(podName, cwd, args);
  const checkout = defineTool({
    name: 'git_checkout',
    description: `Switch the working directory to branch agents/${podName}/<feature>, created from \`from\` when it does not `
      + 'exist yet (default: integration, or main before anything is integrated). Discards uncommitted changes left by '
      + 'earlier work. Call it first.',
    parameters: obj({
      feature: str({ description: 'Feature name: lowercase letters, digits and dashes' }),
      from: opt(str({ description: "Branch to start from when this feature's branch does not exist yet, such as another coder's attempt" })),
    }),
    replay: 'safe',
    // Parallel with list_files or a read, those see the previous feature's checkout.
    executionMode: 'sequential',
    execute: async ({ feature, from }) => {
      if (!FEATURE_PATTERN.test(feature)) return failure(`feature must match ${FEATURE_PATTERN.source}`);
      const cwd = WORK_DIR;
      const branch = `agents/${podName}/${feature}`;
      return attempt(async () => {
        if (!(await isRepository(cwd))) await git(cwd, ['clone', '--config', 'core.symlinks=false', repoUrl, '.']);
        await git(cwd, ['fetch', '--prune', 'origin']);
        await git(cwd, ['reset', '--hard']);
        await git(cwd, ['clean', '-ffdx']);
        const remoteBranch = await git(cwd, ['branch', '--remotes', '--list', `origin/${branch}`]);
        const start = from ?? (await git(cwd, ['branch', '--remotes', '--list', `origin/${INTEGRATION}`]) ? INTEGRATION : 'main');
        await git(cwd, ['checkout', '-B', branch, remoteBranch ? `origin/${branch}` : `origin/${start}`]);
        return `On branch ${branch}${remoteBranch ? ' (existing: this is rework)' : ` (new, from ${start})`}.`;
      });
    },
  });
  const commit = defineTool({
    name: 'git_commit',
    description: 'Stage every change in the working directory and commit it with the given message.',
    parameters: obj({ message: str({ description: '<type>: <what and why>' }) }),
    executionMode: 'sequential',
    execute: async ({ message }) => {
      const cwd = WORK_DIR;
      return attempt(async () => {
        await git(cwd, ['add', '--all']);
        await git(cwd, ['commit', '--message', message]);
        return `Committed ${await git(cwd, ['rev-parse', '--short', 'HEAD'])}.`;
      });
    },
  });
  const push = defineTool({
    name: 'git_push',
    description: 'Push the current branch to the code repository and return the commit SHA.',
    parameters: obj({}),
    replay: 'safe',
    executionMode: 'sequential',
    execute: async () => {
      const cwd = WORK_DIR;
      return attempt(async () => {
        await git(cwd, ['push', 'origin', 'HEAD']);
        const branch = await git(cwd, ['rev-parse', '--abbrev-ref', 'HEAD']);
        return `Pushed ${branch} at ${await git(cwd, ['rev-parse', 'HEAD'])}.`;
      });
    },
  });
  const mergeIntegration = defineTool({
    name: 'git_merge_integration',
    description: 'Merge the latest integration branch into the current branch. On conflicts, the conflicted files keep '
      + 'their conflict markers: edit them to keep both sides\' intent, then git_commit to finish the merge.',
    parameters: obj({}),
    executionMode: 'sequential',
    execute: async () => {
      const cwd = WORK_DIR;
      return attempt(async () => {
        await git(cwd, ['fetch', '--prune', 'origin']);
        try {
          await git(cwd, ['merge', '--no-ff', '--message', `Merge ${INTEGRATION}`, `origin/${INTEGRATION}`]);
          return `Merged ${INTEGRATION} cleanly at ${await git(cwd, ['rev-parse', '--short', 'HEAD'])}.`;
        } catch {
          const conflicted = await git(cwd, ['diff', '--name-only', '--diff-filter=U']);
          if (!conflicted) throw new Error(`could not merge ${INTEGRATION}`);
          return `Conflicts in:\n${conflicted}\nResolve the markers in each file, then git_commit.`;
        }
      });
    },
  });
  const listFiles = defineTool({
    name: 'list_files',
    description: 'List every file of the working copy, tracked or new, one path per line, relative to the repository root.',
    parameters: obj({}),
    replay: 'safe',
    execute: async () => attempt(() => git(WORK_DIR, ['ls-files', '--cached', '--others', '--exclude-standard'])),
  });
  const deleteFile = defineTool({
    name: 'delete_file',
    description: 'Delete one file of the working copy. The deletion is part of the next git_commit.',
    parameters: obj({ path: str({ description: 'File path, relative to the repository root' }) }),
    replay: 'safe',
    execute: async ({ path }, _api, context) => {
      const resolved = await coderEnv().absolutePath(path, context);
      if (!resolved.ok) return failure(resolved.error.message);
      return attempt(async () => {
        await rm(resolved.value, { force: true });
        return `Deleted ${path}.`;
      });
    },
  });
  const fileTools = [createReadTool(), createWriteTool(), createEditTool(), deleteFile];
  return defineExtension({ name: 'coder', tools: [checkout, mergeIntegration, listFiles, ...fileTools, commit, push] });
}

export function coderEnv(): WorkDirEnv {
  mkdirSync(WORK_DIR, { recursive: true });
  return new WorkDirEnv({ cwd: WORK_DIR });
}

export class WorkDirEnv extends NodeExecutionEnv {
  override async absolutePath(path: string, context: Context): Promise<Result<string, FileError>> {
    const resolved = await super.absolutePath(path, context);
    if (!resolved.ok) return resolved;
    const inside = relative(this.cwd, resolved.value);
    const outsideWorkDir = inside === '..' || inside.startsWith(`..${sep}`) || isAbsolute(inside);
    // Writing under .git could install hooks or config that the git tools would then execute.
    const insideGitDir = inside.split(sep).includes('.git');
    if (outsideWorkDir || insideGitDir) return err(new FileError('permission_denied', 'only files of the working copy, outside .git', path));
    return resolved;
  }
}

export async function isRepository(cwd: string): Promise<boolean> {
  try {
    await runFile('git', ['rev-parse', '--git-dir'], { cwd });
    return true;
  } catch {
    return false;
  }
}

export async function runGit(podName: string, cwd: string, args: string[]): Promise<string> {
  const identity = [
    '-c', `http.sslCert=${TLS_DIR}/tls.crt`, '-c', `http.sslKey=${TLS_DIR}/tls.key`, '-c', `http.sslCAInfo=${TLS_DIR}/ca.crt`,
    '-c', `user.name=${podName}`, '-c', `user.email=${podName}@factory.invalid`,
  ];
  const { stdout } = await runFile('git', [...identity, ...args], { cwd, timeout: GIT_TIMEOUT_MS, maxBuffer: GIT_MAX_OUTPUT_BYTES });
  return stdout.trim();
}

async function attempt(action: () => Promise<string>): Promise<ToolExecutionResult> {
  try {
    return { output: [{ type: 'text', text: await action() }] };
  } catch (error) {
    const { stderr, message } = error as { stderr?: string; message: string };
    return failure(stderr?.trim() || message);
  }
}

function failure(text: string): ToolExecutionResult {
  return { output: [{ type: 'text', text }], isError: true };
}
