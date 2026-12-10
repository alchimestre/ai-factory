import { execFile } from 'node:child_process';
import { mkdirSync, realpathSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { isAbsolute, join, relative, sep } from 'node:path';
import { promisify } from 'node:util';
import { BACKGROUND_CONTEXT, type Context } from '@earendil-works/chord/context';
import { defineExtension, defineTool, type ToolExecutionResult } from '@earendil-works/pi-durable';
import { err, FileError, type Result } from '@earendil-works/pi-durable/env';
import { NodeExecutionEnv } from '@earendil-works/pi-durable/env/node';
import { createEditTool, createReadTool, createWriteTool } from '@earendil-works/pi-durable/tools';
import { arr, obj, opt, str } from '@earendil-works/pi-schema';
import { SendMessageRequest } from '@a2a-js/sdk';
import type { Client } from '@a2a-js/sdk/client';
import { connectAgent, isTask, newMessageId, sendText, textOf, waitForTask } from '@leocavalcante/pi-a2a/client';
import { A2A_CONNECTION, DATA_DIR, TLS_DIR } from './service.ts';
import { grepChecked } from './grep.ts';
import { tracked } from './telemetry.ts';

// One working copy per agent: an agent works on one feature at a time, and per-feature copies would fill the volume.
const WORK_DIR = `${DATA_DIR}/work`;
export const INTEGRATION = 'integration';
export const FEATURE_PATTERN = /^[a-z0-9][a-z0-9-]{0,62}$/;
const GIT_TIMEOUT_MS = 120_000;
const GIT_MAX_OUTPUT_BYTES = 1_000_000;
const AGENT_BRANCH = /^agents\/[a-z0-9-]+\/[a-z0-9-]+$/;
const runFile = promisify(execFile);

export function coderExtension(podName: string, repoUrl: string, coderUrls: string[], integratorUrl: string, notes: boolean) {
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
        const start = from ?? (await integrationBranch((args) => git(cwd, args)));
        await git(cwd, ['checkout', '-B', branch, remoteBranch ? `origin/${branch}` : `origin/${start}`]);
        // Pushed at once so other coders find who works on this feature (ask_coder) before the first commit.
        if (!remoteBranch) await git(cwd, ['push', 'origin', `HEAD:refs/heads/${branch}`]);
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
  const merge = defineTool({
    name: 'git_merge',
    description: 'Merge the latest integration branch, or another coder\'s pushed branch agents/<pod>/<feature>, into the '
      + 'current branch. On conflicts, the conflicted files keep their conflict markers: edit them to keep both sides\' '
      + 'intent, then git_commit to finish the merge.',
    parameters: obj({ branch: opt(str({ description: 'integration (default) or agents/<pod>/<feature>' })) }),
    executionMode: 'sequential',
    execute: async ({ branch = INTEGRATION }) => {
      if (branch !== INTEGRATION && !AGENT_BRANCH.test(branch)) return failure('branch must be integration or agents/<pod>/<feature>');
      const cwd = WORK_DIR;
      return attempt(async () => {
        await git(cwd, ['fetch', '--prune', 'origin']);
        const source = branch === INTEGRATION ? await integrationBranch((args) => git(cwd, args)) : branch;
        try {
          await git(cwd, ['merge', '--no-ff', '--message', `Merge ${source}`, `origin/${source}`]);
          return `Merged ${source} cleanly at ${await git(cwd, ['rev-parse', '--short', 'HEAD'])}.`;
        } catch {
          const conflicted = await git(cwd, ['diff', '--name-only', '--diff-filter=U']);
          if (!conflicted) throw new Error(`could not merge ${source}`);
          return `Conflicts in:\n${conflicted}\nResolve the markers in each file, then git_commit.`;
        }
      });
    },
  });
  const status = defineTool({
    name: 'git_status',
    description: 'Show the current branch, uncommitted changes and the last commits of the working copy.',
    parameters: obj({}),
    replay: 'safe',
    execute: async () => attempt(async () => `${await git(WORK_DIR, ['status', '--short', '--branch'])}\n\n${await git(WORK_DIR, ['log', '--oneline', '-5'])}`),
  });
  const askCoder = defineTool({
    name: 'ask_coder',
    description: 'Ask the coder working on another feature a question, such as the routes, data shapes or files it is '
      + 'building, and return its answer. It reads its own working copy to answer and cannot change anything. Takes a minute.',
    parameters: obj({
      feature: str({ description: 'The other feature' }),
      question: str({ description: 'One specific question' }),
    }),
    execute: async ({ feature, question }) => {
      if (!FEATURE_PATTERN.test(feature)) return failure(`feature must match ${FEATURE_PATTERN.source}`);
      return attempt(async () => {
        const peer = await coderOf(git, feature, podName);
        if (!peer) return `No coder has started ${feature} yet. Build from your brief; once ${feature} is delivered, git_merge integration.`;
        // CODER_URLS lists coder-0, coder-1, … in order.
        const peerUrl = coderUrls[Number(peer.slice(peer.lastIndexOf('-') + 1))];
        if (!peerUrl) throw new Error(`${peer} is not a coder of this factory`);
        const answer = await askAgent(peerUrl, newMessageId(), `Feature: ${feature}\n\n${question}`, feature);
        return `${peer}, on agents/${peer}/${feature}, answers:\n${answer}`;
      });
    },
  });
  const listFiles = defineTool({
    name: 'list_files',
    description: 'List every file of the working copy, tracked or new, one path per line, relative to the repository root. '
      + 'With `path`, list only the files under that directory, or that one file.',
    parameters: obj({
      path: opt(str({ description: 'Directory or file path, relative to the repository root' })),
    }),
    replay: 'safe',
    execute: async ({ path }, _api, context) => listFilesUnder((args) => git(WORK_DIR, args), coderEnv(), path, context),
  });
  const grep = defineTool({
    name: 'grep',
    description: 'Search file contents of the working copy (tracked and new files, not binary ones) with a regular expression. '
      + 'Returns up to 200 `path:line:text` lines, each cut to 300 characters.',
    parameters: obj({
      pattern: str({ description: 'Regular expression, POSIX extended (git grep -E)' }),
      path: opt(str({ description: 'Directory or file path, relative to the repository root' })),
    }),
    replay: 'safe',
    execute: async ({ pattern, path }, _api, context) => {
      const env = coderEnv();
      const result = await grepChecked(env.cwd, pattern, path, (p) => resolveInWorkingCopy(p, context, env));
      return result.isError ? failure(result.text) : { output: [{ type: 'text', text: result.text }] };
    },
  });
  const deleteFile = defineTool({
    name: 'delete_file',
    description: 'Delete one file of the working copy. The deletion is part of the next git_commit.',
    parameters: obj({ path: str({ description: 'File path, relative to the repository root' }) }),
    replay: 'safe',
    execute: async ({ path }, _api, context) => {
      const env = coderEnv();
      const resolved = await resolveInWorkingCopy(path, context, env);
      if (!resolved.ok) return failure(resolved.error.message);
      return attempt(async () => {
        await rm(join(env.cwd, resolved.value), { force: true });
        return `Deleted ${path}.`;
      });
    },
  });
  const lookupNotes = defineTool({
    name: 'lookup_notes',
    description: 'Search the notes about the code on integration: facts about its behaviour (limits, defaults, error paths, '
      + 'conventions), each checked against the code. Returns the best matches.',
    parameters: obj({ query: str({ description: 'Words to search for, such as a route, a function or a behaviour' }) }),
    replay: 'safe',
    execute: async ({ query }) => attempt(async () => JSON.stringify(await callIntegrator(integratorUrl, '/notes/lookup', { query }))),
  });
  const draftNote = defineTool({
    name: 'draft_note',
    description: 'Propose a note about behaviour you verified, for every later coder, planner and reviewer. A reviewer checks it '
      + 'against the quoted lines on integration: a note about code not integrated yet waits until that code is. '
      + 'One to five quotes.',
    parameters: obj({
      text: str({ description: 'One fact in one or two sentences: a limit, default, condition, error path or convention' }),
      quotes: arr(obj({
        path: str({ description: 'File path, relative to the repository root' }),
        line: str({ description: 'One whole line of that file, copied exactly, that shows the fact' }),
      })),
    }),
    execute: async ({ text, quotes }) => attempt(async () => JSON.stringify(await callIntegrator(integratorUrl, '/notes/drafts', { text, quotes }))),
  });
  const fileTools = [createReadTool(), createWriteTool(), createEditTool(), deleteFile];
  const noteTools = notes ? [lookupNotes, draftNote] : [];
  return defineExtension({ name: 'coder', tools: [checkout, merge, status, listFiles, grep, ...fileTools, commit, push, askCoder, ...noteTools] });
}

async function callIntegrator(integratorUrl: string, path: string, body: object): Promise<object> {
  const response = await fetch(integratorUrl + path, { method: 'POST', body: JSON.stringify(body), headers: { 'Content-Type': 'application/json' } });
  const result = (await response.json()) as { error?: string };
  if (!response.ok) throw new Error(result.error ?? `the integrator answered ${response.status}`);
  return result;
}

// shortcut: when two coders hold the feature's branch (a handover), the one with the newest commit wins; ties pick either.
async function coderOf(git: (cwd: string, args: string[]) => Promise<string>, feature: string, self: string): Promise<string | undefined> {
  const listing = await git(WORK_DIR, ['ls-remote', '--heads', 'origin', `refs/heads/agents/*/${feature}`]);
  const pods = listing.split('\n').filter(Boolean).map((line) => line.split('/')[3]).filter((pod) => pod !== self);
  if (pods.length <= 1) return pods[0];
  await git(WORK_DIR, ['fetch', 'origin']);
  const refs = pods.map((pod) => `refs/remotes/origin/agents/${pod}/${feature}`);
  const newest = await git(WORK_DIR, ['for-each-ref', '--sort=-committerdate', '--count=1', '--format=%(refname)', ...refs]);
  return newest.split('/')[4];
}

// The agent dedupes on messageId, so a replayed call with the same id resumes the same task.
export function askAgent(url: string, messageId: string, text: string, what: string): Promise<string> {
  return tracked(agentOf(url), what, async () => {
    const client = await connectAgent(url, A2A_CONNECTION);
    const response = await sendMessage(client, text, messageId);
    const result = isTask(response) ? await waitForTask(client, response.id) : response;
    return textOf(result);
  });
}

// A cluster addresses agents as <pod name>.<service>; locally every agent is localhost.
export function agentOf(url: string): string {
  return new URL(url).hostname.split('.')[0];
}

const A2A_TEXT_BYTES = 8_192;
const LONG_MESSAGE_CAPTION = 'This request is too long for a text message, so it is the attached document message.md. '
  + 'It comes from the same sender as this line: read it and act on it exactly as you would on a text message.';

// A2A text parts stop at 8192 bytes; a longer brief, rework request or specification travels as one inline document.
export function sendMessage(client: Client, text: string, messageId: string) {
  if (Buffer.byteLength(text) <= A2A_TEXT_BYTES) return sendText(client, text, { messageId });
  const document = { raw: Buffer.from(text).toString('base64'), mediaType: 'text/markdown', filename: 'message.md' };
  const message = { messageId, role: 'ROLE_USER', parts: [{ text: LONG_MESSAGE_CAPTION, mediaType: 'text/plain' }, document] };
  return client.sendMessage(SendMessageRequest.fromJSON({ message, configuration: { returnImmediately: true } }));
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

// The containment check of the file tools: a path relative to the repository root ("" for the root), or the refusal.
export async function resolveInWorkingCopy(path: string, context: Context = BACKGROUND_CONTEXT, env: WorkDirEnv = coderEnv()): Promise<Result<string, FileError>> {
  const resolved = await env.absolutePath(path, context);
  if (!resolved.ok) return resolved;
  return { ok: true, value: relative(env.cwd, resolved.value) };
}

// Paths go after `--` and are literal, so git reads them neither as options nor as globs or pathspec magic.
export async function listFilesUnder(git: (args: string[]) => Promise<string>, env: WorkDirEnv, path: string | undefined, context: Context = BACKGROUND_CONTEXT): Promise<ToolExecutionResult> {
  const resolved = await resolveInWorkingCopy(path ?? '', context, env);
  if (!resolved.ok) return failure(resolved.error.message);
  const filter = resolved.value === '' ? [] : ['--', resolved.value];
  return attempt(() => git(['--literal-pathspecs', 'ls-files', '--cached', '--others', '--exclude-standard', ...filter]));
}

// A directory inside another repository is no repository of its own: git commands there would change the outer one.
export async function isRepository(cwd: string): Promise<boolean> {
  try {
    const { stdout } = await runFile('git', ['rev-parse', '--show-toplevel'], { cwd });
    return stdout.trim() === realpathSync(cwd);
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

export async function integrationBranch(git: (args: string[]) => Promise<string>): Promise<string> {
  return (await git(['branch', '--remotes', '--list', `origin/${INTEGRATION}`])) ? INTEGRATION : 'main';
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
