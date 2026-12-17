// A lightweight git host: serves bare repositories over git smart HTTP, identifying callers by the header the proxy sets from their certificate.
// Writes are enforced by the update hooks installed in each bare repo (see hooks.ts).
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { statSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const PORT = Number(process.env.PORT ?? 3000);
const DATA = process.env.GIT_DATA ?? '/data/git';
const NAME = /^[A-Za-z0-9_][A-Za-z0-9._-]*$/;
// Request bodies over this many bytes (1 GiB) are refused with 413.
const MAX_BODY = 1073741824;
const BACKEND = join(execFileSync('git', ['--exec-path'], { encoding: 'utf8' }).trim(), 'git-http-backend');

function reply(res: ServerResponse, status: number, text: string): void {
  if (res.headersSent) {
    res.destroy();
    return;
  }
  res.writeHead(status, { 'Content-Type': 'text/plain' });
  res.end(`${text}\n`);
}

function repoExists(owner: string, repo: string): boolean {
  try {
    return statSync(join(DATA, owner, `${repo}.git`)).isDirectory();
  } catch {
    return false;
  }
}

// Read rules: scenarios is readable by judges only, code by every agent pod.
function mayRead(caller: string, repo: string): boolean {
  if (repo === 'scenarios') return caller.startsWith('judge-');
  return repo === 'code';
}

function serveArchive(res: ServerResponse, owner: string, repo: string, sha: string): void {
  if (!/^[0-9a-fA-F]{4,64}$/.test(sha)) return reply(res, 404, 'not found');
  const git = spawn('git', ['archive', '--format=tar.gz', `--prefix=${repo}/`, sha], {
    cwd: join(DATA, owner, `${repo}.git`),
    stdio: ['ignore', 'pipe', 'ignore'],
  });
  let started = false;
  git.on('error', () => reply(res, 500, 'git failed'));
  git.stdout.on('data', (chunk: Buffer) => {
    if (!started) {
      started = true;
      res.writeHead(200, { 'Content-Type': 'application/gzip' });
    }
    if (!res.write(chunk)) {
      git.stdout.pause();
      res.once('drain', () => git.stdout.resume());
    }
  });
  git.on('close', (code) => {
    if (started) return code === 0 ? res.end() : res.destroy();
    if (code === 0) {
      res.writeHead(200, { 'Content-Type': 'application/gzip' });
      return res.end();
    }
    reply(res, 404, 'not found');
  });
  res.on('close', () => git.kill());
}

function cgiEnv(req: IncomingMessage, caller: string, pathname: string, query: string): Record<string, string> {
  const env: Record<string, string> = {
    PATH: process.env.PATH ?? '',
    HOME: process.env.HOME ?? '/tmp',
    GIT_PROJECT_ROOT: DATA,
    GIT_HTTP_EXPORT_ALL: '1',
    REMOTE_USER: caller,
    POD_NAME: caller,
    REQUEST_METHOD: req.method ?? 'GET',
    PATH_INFO: pathname,
    QUERY_STRING: query,
    SERVER_PROTOCOL: 'HTTP/1.1',
    GATEWAY_INTERFACE: 'CGI/1.1',
  };
  const single = (value: string | string[] | undefined): string | undefined => (Array.isArray(value) ? value[0] : value);
  const type = single(req.headers['content-type']);
  const length = single(req.headers['content-length']);
  const encoding = single(req.headers['content-encoding']);
  const protocol = single(req.headers['git-protocol']);
  if (type) env.CONTENT_TYPE = type;
  if (length) env.CONTENT_LENGTH = length;
  if (encoding) env.HTTP_CONTENT_ENCODING = encoding;
  if (protocol) env.HTTP_GIT_PROTOCOL = protocol;
  return env;
}

function serveBackend(req: IncomingMessage, res: ServerResponse, env: Record<string, string>, maxBody: number): void {
  const cgi: ChildProcess = spawn(BACKEND, [], { env, stdio: ['pipe', 'pipe', 'inherit'] });
  const out = cgi.stdout!;
  let head: Buffer = Buffer.alloc(0);
  let headDone = false;
  let tooBig = false;
  let received = 0;
  cgi.on('error', () => reply(res, 500, 'git backend failed'));
  cgi.stdin!.on('error', () => {});
  req.pipe(cgi.stdin!);
  req.on('data', (chunk: Buffer) => {
    received += chunk.length;
    if (tooBig || received <= maxBody) return;
    tooBig = true;
    req.unpipe(cgi.stdin!);
    req.resume();
    cgi.kill('SIGKILL');
  });
  out.on('data', (chunk: Buffer) => {
    if (headDone) {
      if (!res.write(chunk)) {
        out.pause();
        res.once('drain', () => out.resume());
      }
      return;
    }
    head = Buffer.concat([head, chunk]);
    const match = /\r?\n\r?\n/.exec(head.toString('latin1'));
    if (!match) return;
    headDone = true;
    let status = 200;
    const headers: Record<string, string> = {};
    for (const line of head.toString('latin1', 0, match.index).split(/\r?\n/)) {
      const colon = line.indexOf(':');
      if (colon < 0) continue;
      const key = line.slice(0, colon).trim();
      const value = line.slice(colon + 1).trim();
      if (key.toLowerCase() === 'status') status = parseInt(value, 10) || 200;
      else headers[key] = value;
    }
    res.writeHead(status, headers);
    const rest = head.subarray(match.index + match[0].length);
    if (rest.length > 0) res.write(rest);
  });
  cgi.on('close', (code) => {
    if (tooBig) {
      if (res.headersSent) {
        res.destroy();
        req.destroy();
        return;
      }
      reply(res, 413, 'request body too large');
      res.once('finish', () => req.destroy());
      return;
    }
    if (headDone) return res.end();
    reply(res, 500, `git backend exited with ${code}`);
  });
  res.on('close', () => cgi.kill());
}

const ARCHIVE_ROUTE = /^\/api\/v1\/repos\/([^/]+)\/([^/]+)\/archive\/([^/]+)\.tar\.gz$/;

export function createHandler({ maxBody = MAX_BODY }: { maxBody?: number } = {}) {
  return (req: IncomingMessage, res: ServerResponse): void => handle(req, res, maxBody);
}

function handle(req: IncomingMessage, res: ServerResponse, maxBody: number): void {
  const url = new URL(req.url ?? '/', 'http://localhost');
  const raw = req.headers['x-webauth-user'];
  const caller = (Array.isArray(raw) ? raw[0] : raw)?.trim() ?? '';
  if (caller === '') return reply(res, 401, 'authentication required');
  if (!NAME.test(caller)) return reply(res, 403, 'forbidden');

  const archive = ARCHIVE_ROUTE.exec(url.pathname);
  const smart = /^\/([^/]+)\/([^/]+)\.git(\/.*)?$/.exec(url.pathname);
  const match = archive ?? smart;
  if (!match) return reply(res, 404, 'not found');
  const [, owner, repo] = match;
  if (!NAME.test(owner) || !NAME.test(repo) || !repoExists(owner, repo)) return reply(res, 404, 'not found');
  if (!mayRead(caller, repo)) return reply(res, 403, 'forbidden');

  if (archive) {
    if (req.method !== 'GET') return reply(res, 405, 'method not allowed');
    return serveArchive(res, owner, repo, archive[3]);
  }
  const length = req.headers['content-length'];
  if (length !== undefined && !/^\d+$/.test(length)) return reply(res, 400, 'invalid content-length');
  const declared = Number(length ?? 0);
  if (declared > maxBody) return reply(res, 413, 'request body too large');
  serveBackend(req, res, cgiEnv(req, caller, url.pathname, url.search.slice(1)), maxBody);
}

// Listen only when run as the program, so tests can import createHandler.
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  createServer(createHandler()).listen(PORT, '127.0.0.1', () => console.log(`git-host listening on 127.0.0.1:${PORT}`));
}
