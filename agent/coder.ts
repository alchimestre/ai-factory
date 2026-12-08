import { execFile } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { isAbsolute, relative, sep } from 'node:path';
import { promisify } from 'node:util';
import type { Context } from '@earendil-works/chord/context';
import { defineExtension, defineTool, type ConversationId, type EnvTarget, type ToolExecutionResult } from '@earendil-works/pi-durable';
import { err, FileError, type Result } from '@earendil-works/pi-durable/env';
import { NodeExecutionEnv } from '@earendil-works/pi-durable/env/node';
import { createEditTool, createReadTool, createWriteTool } from '@earendil-works/pi-durable/tools';
import { obj, str } from '@earendil-works/pi-schema';

const WORK_ROOT = '/data/work';
const TLS_DIR = '/tls';
const FEATURE_PATTERN = /^[a-z0-9][a-z0-9-]{0,62}$/;
const GIT_TIMEOUT_MS = 120_000;
const GIT_MAX_OUTPUT_BYTES = 1_000_000;
const runFile = promisify(execFile);

export function coderExtension(podName: string, repoUrl: string) {
  const git = (cwd: string, args: string[]) => runGit(podName, cwd, args);
  const checkout = defineTool({
    name: 'git_checkout',
    description: `Clone the code repository into your working directory and switch to branch agents/${podName}/<feature>, `
      + 'created from main when it does not exist yet. Call it first.',
    parameters: obj({ feature: str({ description: 'Feature name: lowercase letters, digits and dashes' }) }),
    replay: 'safe',
    execute: async ({ feature }, api) => {
      if (!FEATURE_PATTERN.test(feature)) return failure(`feature must match ${FEATURE_PATTERN.source}`);
      const cwd = workDir(api.conversationId);
      const branch = `agents/${podName}/${feature}`;
      return attempt(async () => {
        if (!(await isRepository(cwd))) await git(cwd, ['clone', '--config', 'core.symlinks=false', repoUrl, '.']);
        await git(cwd, ['fetch', 'origin']);
        const remoteBranch = await git(cwd, ['branch', '--remotes', '--list', `origin/${branch}`]);
        await git(cwd, ['checkout', '-B', branch, remoteBranch ? `origin/${branch}` : 'origin/main']);
        return `On branch ${branch}${remoteBranch ? ' (existing: this is rework)' : ' (new, from main)'}.`;
      });
    },
  });
  const commit = defineTool({
    name: 'git_commit',
    description: 'Stage every change in the working directory and commit it with the given message.',
    parameters: obj({ message: str({ description: '<type>: <what and why>' }) }),
    execute: async ({ message }, api) => {
      const cwd = workDir(api.conversationId);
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
    execute: async (_args, api) => {
      const cwd = workDir(api.conversationId);
      return attempt(async () => {
        await git(cwd, ['push', 'origin', 'HEAD']);
        const branch = await git(cwd, ['rev-parse', '--abbrev-ref', 'HEAD']);
        return `Pushed ${branch} at ${await git(cwd, ['rev-parse', 'HEAD'])}.`;
      });
    },
  });
  return defineExtension({ name: 'coder', tools: [checkout, createReadTool(), createWriteTool(), createEditTool(), commit, push] });
}

export function coderEnv(target: EnvTarget): WorkDirEnv {
  const cwd = workDir(target.conversationId);
  mkdirSync(cwd, { recursive: true });
  return new WorkDirEnv({ cwd });
}

export class WorkDirEnv extends NodeExecutionEnv {
  override async absolutePath(path: string, context: Context): Promise<Result<string, FileError>> {
    const resolved = await super.absolutePath(path, context);
    if (!resolved.ok) return resolved;
    const inside = relative(this.cwd, resolved.value);
    const outsideWorkDir = inside.startsWith('..') || isAbsolute(inside);
    // Writing under .git could install hooks or config that the git tools would then execute.
    const insideGitDir = inside.split(sep).includes('.git');
    if (outsideWorkDir || insideGitDir) return err(new FileError('permission_denied', 'only files of the working copy, outside .git', path));
    return resolved;
  }
}

function workDir(conversationId: ConversationId): string {
  return `${WORK_ROOT}/${conversationId}`;
}

async function isRepository(cwd: string): Promise<boolean> {
  try {
    await runFile('git', ['rev-parse', '--git-dir'], { cwd });
    return true;
  } catch {
    return false;
  }
}

async function runGit(podName: string, cwd: string, args: string[]): Promise<string> {
  const identity = [
    '-c', `http.sslCert=${TLS_DIR}/tls.crt`, '-c', `http.sslKey=${TLS_DIR}/tls.key`, '-c', `http.sslCAInfo=${TLS_DIR}/ca.crt`,
    '-c', `user.name=${podName}`, '-c', `user.email=${podName}@agents.svc`,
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
