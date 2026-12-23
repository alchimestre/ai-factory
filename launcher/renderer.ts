// The renderer that runs beside a sandbox's app: GET /render?path=/x returns the page's HTML as headless Chromium shows it once scripts have run.
// Both launchers run it in the browser image through inspection.ts's browserCommand, which writes INSPECT_SCRIPT to a file and runs it with node.
import { NPM_CACHE } from './inspection.ts';

export const RENDER_TIMEOUT_MS = 10_000;

// Plain CommonJS: it runs as /tmp/inspect.js next to the playwright package that browserCommand installs.
// playwright is required on first use, so a bad request is answered without a browser.
export const RENDER_SCRIPT = `
const http = require('node:http');
const appUrl = process.env.RENDER_APP_URL;
const TEXT = 'text/plain; charset=utf-8';
let browser;
function getBrowser() {
  if (!browser) {
    browser = require('playwright').chromium.launch({ args: ['--no-sandbox'] }).catch((error) => {
      browser = undefined;
      throw error;
    });
  }
  return browser;
}
function send(response, status, type, body) {
  response.writeHead(status, { 'Content-Type': type });
  response.end(body);
}
http.createServer(async (request, response) => {
  const url = new URL(request.url, 'http://renderer');
  if (request.method !== 'GET' || url.pathname !== '/render') return send(response, 404, TEXT, 'not found');
  const path = url.searchParams.get('path');
  if (!path || !path.startsWith('/')) return send(response, 400, TEXT, 'path must start with /');
  let context;
  try {
    const headers = request.headers.cookie ? { Cookie: request.headers.cookie } : {};
    context = await (await getBrowser()).newContext({ extraHTTPHeaders: headers });
    const page = await context.newPage();
    await page.goto(appUrl + path, { waitUntil: 'networkidle', timeout: ${RENDER_TIMEOUT_MS} });
    const html = await page.evaluate(() => document.documentElement.outerHTML);
    send(response, 200, 'text/html; charset=utf-8', html);
  } catch (error) {
    send(response, 502, TEXT, String((error && error.message) || error));
  } finally {
    if (context) await context.close().catch(() => undefined);
  }
}).listen(Number(process.env.RENDER_PORT));
`;

// The environment the renderer container needs; the app is reached at its own loopback, as the inspection browser does.
// npm_config_cache is under /tmp because the sandbox's /build-cache is not mounted in the renderer; it must override the sandbox env's value.
export function renderEnv(appPort: number, renderPort: number): Record<string, string> {
  return { INSPECT_SCRIPT: RENDER_SCRIPT, RENDER_PORT: String(renderPort), RENDER_APP_URL: `http://127.0.0.1:${appPort}`, npm_config_cache: NPM_CACHE };
}
