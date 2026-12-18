import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { createServer as createTcpServer } from 'node:net';
import type { AddressInfo } from 'node:net';
import { RENDER_SCRIPT, renderEnv } from '../renderer.ts';

// The renderer needs the playwright package and its Chromium; where they are missing, the browser tests are skipped.
let modules: string | undefined;
try {
  modules = createRequire(import.meta.url).resolve('playwright').replace(/node_modules[\\/].*$/, 'node_modules');
} catch {
  modules = undefined;
}
const skip = modules === undefined ? 'playwright is not installed' : false;

async function freePort(): Promise<number> {
  const server = createTcpServer();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  await new Promise((resolve) => server.close(resolve));
  return port;
}

// Runs the renderer script against an app at appPort and returns its address and a stop function.
async function startRenderer(appPort: number): Promise<{ url: string; stop: () => void }> {
  const port = await freePort();
  const env = { ...process.env, ...(modules && { NODE_PATH: modules }), ...renderEnv(appPort, port) };
  const child = spawn(process.execPath, ['-e', RENDER_SCRIPT], { env, stdio: 'ignore' });
  const url = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 100; i++) {
    if (await fetch(`${url}/`).then(() => true, () => false)) return { url, stop: () => child.kill() };
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  child.kill();
  throw new Error('the renderer did not start');
}

test('a path that is missing or does not start with / is answered 400 as text', async () => {
  const renderer = await startRenderer(1);
  try {
    for (const query of ['?path=foo', '', '?path=']) {
      const response = await fetch(`${renderer.url}/render${query}`);
      assert.equal(response.status, 400);
      assert.match(response.headers.get('content-type') ?? '', /^text\/plain/);
    }
  } finally {
    renderer.stop();
  }
});

test('the page is returned as Chromium shows it after its script filled a list from a fetch', { skip }, async () => {
  const cookies: (string | undefined)[] = [];
  const app = http.createServer((request, response) => {
    cookies.push(request.headers.cookie);
    if (request.url === '/items') return void response.writeHead(200, { 'Content-Type': 'application/json' }).end('["alpha","beta"]');
    response.writeHead(200, { 'Content-Type': 'text/html' });
    response.end('<ul id="l"></ul><script>fetch("/items").then(r => r.json()).then(items => { for (const i of items) document.getElementById("l").innerHTML += "<li>" + i + "</li>"; });</script>');
  });
  await new Promise<void>((resolve) => app.listen(0, '127.0.0.1', resolve));
  const renderer = await startRenderer((app.address() as AddressInfo).port);
  try {
    const response = await fetch(`${renderer.url}/render?path=/`, { headers: { Cookie: 'session=abc' } });
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('content-type'), 'text/html; charset=utf-8');
    const html = await response.text();
    assert.match(html, /<li>alpha<\/li><li>beta<\/li>/);
    assert.ok(cookies.includes('session=abc'));
  } finally {
    renderer.stop();
    app.close();
    app.closeAllConnections();
  }
});

test('an app that cannot be reached is answered 502 with the error text', { skip }, async () => {
  const renderer = await startRenderer(await freePort());
  try {
    const response = await fetch(`${renderer.url}/render?path=/`);
    assert.equal(response.status, 502);
    assert.match(response.headers.get('content-type') ?? '', /^text\/plain/);
    assert.match(await response.text(), /ERR_CONNECTION_REFUSED|net::/);
  } finally {
    renderer.stop();
  }
});
