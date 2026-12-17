import assert from 'node:assert/strict';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer as createHttpServer, request, type Server } from 'node:http';
import { connect, createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { gunzipSync } from 'node:zlib';
import { CODE_HOOK, SCENARIOS_HOOK, installHook } from '../hooks.ts';
import { has } from './helpers.ts';

const IDENTITY = ['-c', 'user.name=t', '-c', 'user.email=t@t.invalid', '-c', 'commit.gpgsign=false'];
const SCRIPT = join(import.meta.dirname, '..', 'git-host.ts');

const archivePath = (repo: string, sha: string) => `/api/v1/repos/factory/${repo}/archive/${sha}.tar.gz`;

function run(args: string[], cwd: string, command = 'git'): Promise<{ ok: boolean; out: string; err: string }> {
  return new Promise((resolve) => {
    const env: Record<string, string> = { ...(process.env as Record<string, string>), GIT_TERMINAL_PROMPT: '0' };
    delete env.POD_NAME;
    const child = spawn(command, command === 'git' ? [...IDENTITY, ...args] : args, { cwd, env });
    let out = '';
    let err = '';
    child.stdout.on('data', (d: Buffer) => (out += d));
    child.stderr.on('data', (d: Buffer) => (err += d));
    child.on('error', (e) => resolve({ ok: false, out, err: String(e) }));
    child.on('close', (code) => resolve({ ok: code === 0, out: out.trim(), err }));
  });
}

function freePort(): Promise<number> {
  return new Promise((resolve) => {
    const s = createServer();
    s.listen(0, '127.0.0.1', () => {
      const { port } = s.address() as { port: number };
      s.close(() => resolve(port));
    });
  });
}

describe('git host', () => {
  let ready = false;
  let root: string;
  let work: string;
  let base: string;
  let sha: string;
  let child: ChildProcess;
  let small: Server;
  let smallBase: string;

  const as = (user: string) => ['-c', `http.extraHeader=X-WEBAUTH-USER: ${user}`];

  before(async () => {
    const exec = await run(['--exec-path'], tmpdir());
    if (!exec.ok) return;
    const backend = await run(['-h'], tmpdir(), join(exec.out, 'git-http-backend'));
    if (backend.err.includes('ENOENT')) return;
    root = mkdtempSync(join(tmpdir(), 'git-host-test-'));
    const data = join(root, 'data');
    work = join(root, 'work');
    mkdirSync(join(data, 'factory'), { recursive: true });
    assert.ok((await run(['init', '--quiet', '--initial-branch=main', work], root)).ok);
    writeFileSync(join(work, 'hello.txt'), 'hi\n');
    writeFileSync(join(work, 'README.md'), '# readme\n');
    mkdirSync(join(work, 'src'));
    writeFileSync(join(work, 'src', 'a.txt'), 'alpha\n');
    assert.ok((await run(['add', '.'], work)).ok);
    assert.ok((await run(['commit', '-m', 'start'], work)).ok);
    const hooks = { code: CODE_HOOK, scenarios: SCENARIOS_HOOK };
    for (const [name, hook] of Object.entries(hooks)) {
      const bare = join(data, 'factory', `${name}.git`);
      assert.ok((await run(['init', '--quiet', '--bare', '--initial-branch=main', bare], root)).ok);
      assert.ok((await run(['push', bare, 'HEAD:refs/heads/main'], work)).ok);
      installHook(bare, hook);
    }
    sha = (await run(['rev-parse', 'HEAD'], work)).out;
    const port = await freePort();
    base = `http://127.0.0.1:${port}`;
    child = spawn(process.execPath, [SCRIPT], {
      env: { ...(process.env as Record<string, string>), PORT: String(port), GIT_DATA: data },
      stdio: ['ignore', 'pipe', 'inherit'],
    });
    await new Promise<void>((resolve, reject) => {
      child.on('error', reject);
      child.on('exit', () => reject(new Error('git-host exited early')));
      child.stdout!.on('data', (d: Buffer) => d.toString().includes('listening') && resolve());
    });
    process.env.GIT_DATA = data;
    const { createHandler } = await import('../git-host.ts');
    small = createHttpServer(createHandler({ maxBody: 16 }));
    const smallPort = await freePort();
    await new Promise<void>((resolve) => small.listen(smallPort, '127.0.0.1', resolve));
    smallBase = `http://127.0.0.1:${smallPort}`;
    ready = true;
  });

  after(() => {
    child?.kill();
    small?.close();
    small?.closeAllConnections();
    if (root) rmSync(root, { recursive: true, force: true });
  });

  it('accepts a coder push to its own branch and refuses one to integration', async () => {
    if (!ready) return; // git or git-http-backend missing
    const own = await run([...as('coder-1'), 'push', `${base}/factory/code.git`, 'HEAD:refs/heads/agents/coder-1/x'], work);
    assert.ok(own.ok, own.err);
    const other = await run([...as('coder-1'), 'push', `${base}/factory/code.git`, 'HEAD:refs/heads/integration'], work);
    assert.equal(other.ok, false);
  });

  it('refuses a scenarios clone for a coder and allows it for a judge', async () => {
    if (!ready) return;
    const denied = await run([...as('coder-1'), 'clone', `${base}/factory/scenarios.git`, join(root, 'c1')], root);
    assert.equal(denied.ok, false);
    assert.match(denied.err, /403/);
    const allowed = await run([...as('judge-1'), 'clone', `${base}/factory/scenarios.git`, join(root, 'j1')], root);
    assert.ok(allowed.ok, allowed.err);
  });

  it('answers 401 without identity and 404 for unknown repositories', async () => {
    if (!ready) return;
    assert.equal((await fetch(`${base}/factory/code.git/info/refs?service=git-upload-pack`)).status, 401);
    const empty = await fetch(`${base}/factory/code.git/info/refs?service=git-upload-pack`, { headers: { 'X-WEBAUTH-USER': '' } });
    assert.equal(empty.status, 401);
    const headers = { 'X-WEBAUTH-USER': 'coder-1' };
    assert.equal((await fetch(`${base}/nobody/code.git/info/refs?service=git-upload-pack`, { headers })).status, 404);
    assert.equal((await fetch(`${base}/factory/nope.git/info/refs?service=git-upload-pack`, { headers })).status, 404);
  });

  it('answers 403 for an identity that is not a pod name', async () => {
    if (!ready) return;
    const res = await fetch(`${base}/factory/code.git/info/refs?service=git-upload-pack`, { headers: { 'X-WEBAUTH-USER': 'not a pod!' } });
    assert.equal(res.status, 403);
  });

  const post = (url: string, chunks: Buffer[], length?: number): Promise<number> =>
    new Promise((resolve, reject) => {
      const headers: Record<string, string | number> = { 'X-WEBAUTH-USER': 'coder-1', 'Content-Type': 'application/x-git-upload-pack-request' };
      if (length !== undefined) headers['Content-Length'] = length;
      const req = request(`${url}/factory/code.git/git-upload-pack`, { method: 'POST', headers }, (res) => {
        res.resume();
        resolve(res.statusCode ?? 0);
      });
      req.on('error', () => {}); // the server may cut the upload after answering
      setTimeout(() => reject(new Error('no response')), 10000).unref();
      for (const chunk of chunks) req.write(chunk);
      req.end();
    });

  const backends = (): string => spawnSync('pgrep', ['-f', '-P', String(process.pid), 'git-http-backend'], { encoding: 'utf8' }).stdout.trim();

  it('answers 413 for a declared body over the cap without starting a backend', async () => {
    if (!ready || !has('pgrep')) return;
    assert.equal(await post(smallBase, [Buffer.alloc(4096)], 4096), 413);
    assert.equal(backends(), '');
  });

  it('answers 413 for a streamed body over the cap and leaves no backend process', async () => {
    if (!ready || !has('pgrep')) return;
    assert.equal(await post(smallBase, [Buffer.alloc(600), Buffer.alloc(600), Buffer.alloc(600)]), 413);
    assert.equal(backends(), '');
  });

  it('still serves a body under the cap', async () => {
    if (!ready) return;
    const status = await post(smallBase, [Buffer.from('0000')]);
    assert.notEqual(status, 413);
  });

  const rawStatus = (port: string, lines: string[]): Promise<number> =>
    new Promise((resolve, reject) => {
      const socket = connect(Number(port), '127.0.0.1', () => socket.write(`${lines.join('\r\n')}\r\n\r\n`));
      let text = '';
      socket.on('data', (d: Buffer) => {
        text += d;
        if (text.includes('\r\n')) {
          socket.destroy();
          resolve(Number(text.split(' ')[1]));
        }
      });
      socket.on('error', reject);
    });

  it('answers 400 for a Content-Length that is not a non-negative integer', async () => {
    if (!ready) return;
    const port = new URL(smallBase).port;
    for (const length of ['abc', '-1']) {
      const status = await rawStatus(port, ['POST /factory/code.git/git-upload-pack HTTP/1.1', 'Host: x', 'X-WEBAUTH-USER: coder-1', `Content-Length: ${length}`]);
      assert.equal(status, 400, length);
    }
  });

  it('refuses a body over a small maxBody and accepts one within it', async () => {
    if (!ready) return;
    assert.equal(await post(smallBase, [Buffer.alloc(17)], 17), 413);
    assert.notEqual(await post(smallBase, [Buffer.alloc(16)], 16), 413);
  });

  it('treats paths with an empty owner, repo or sha as no archive request', async () => {
    if (!ready) return;
    const headers = { 'X-WEBAUTH-USER': 'coder-1' };
    for (const path of ['/api/v1/repos//code/archive/s.tar.gz', '/api/v1/repos/factory//archive/s.tar.gz', '/api/v1/repos/factory/code/archive/.tar.gz']) {
      assert.equal((await fetch(`${base}${path}`, { headers })).status, 404, path);
    }
    assert.equal((await fetch(`${base}/api/v1/repos/factory/code/archive/${sha}.tar.gz`, { headers })).status, 200);
  });

  it('streams an archive of a commit and answers 404 for a bad sha', async () => {
    if (!ready) return;
    const headers = { 'X-WEBAUTH-USER': 'coder-1' };
    const ok = await fetch(`${base}${archivePath('code', sha)}`, { headers });
    assert.equal(ok.status, 200);
    assert.equal(ok.headers.get('content-type'), 'application/gzip');
    const tar = gunzipSync(Buffer.from(await ok.arrayBuffer()));
    assert.ok(tar.toString('latin1').includes('hello.txt'));
    const bad = await fetch(`${base}${archivePath('code', '0'.repeat(40))}`, { headers });
    assert.equal(bad.status, 404);
    const denied = await fetch(`${base}${archivePath('scenarios', sha)}`, { headers });
    assert.equal(denied.status, 403);
  });

  it('puts every archive entry under <repo>/ so strip-components=1 yields the top-level files', async () => {
    if (!ready) return;
    const res = await fetch(`${base}${archivePath('code', sha)}`, { headers: { 'X-WEBAUTH-USER': 'coder-1' } });
    assert.equal(res.status, 200);
    const file = join(root, 'archive.tar.gz');
    writeFileSync(file, Buffer.from(await res.arrayBuffer()));
    const list = await run(['tzf', file], root, 'tar');
    assert.ok(list.ok, list.err);
    const entries = list.out.split('\n');
    assert.ok(entries.length >= 3);
    for (const entry of entries) assert.ok(entry.startsWith('code/'), `entry ${entry}`);
    const dest = join(root, 'unpacked');
    mkdirSync(dest);
    const unpack = await run(['xzf', file, '--strip-components=1', '-C', dest], root, 'tar');
    assert.ok(unpack.ok, unpack.err);
    assert.equal(readFileSync(join(dest, 'README.md'), 'utf8'), '# readme\n');
    assert.equal(readFileSync(join(dest, 'src', 'a.txt'), 'utf8'), 'alpha\n');
  });
});
