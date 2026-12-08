import { createServer } from 'node:http';
import { readdir } from 'node:fs/promises';

const DEFAULT_PORT = 8080;
const ROUTES_DIR = new URL('./routes/', import.meta.url);

// Each feature adds its own module to routes/ instead of editing this file, so features built in parallel do not conflict.
// A route module exports `route(request, response, url)`: it answers and returns true when the request is its own.
export async function loadRoutes() {
  const files = (await readdir(ROUTES_DIR)).filter((file) => file.endsWith('.js')).sort();
  return Promise.all(files.map(async (file) => (await import(new URL(file, ROUTES_DIR))).route));
}

export function createApp(routes) {
  return createServer(async (request, response) => {
    const url = new URL(request.url, 'http://localhost');
    try {
      for (const route of routes) if (await route(request, response, url)) return;
      sendJson(response, 404, { error: 'not found' });
    } catch (error) {
      if (!response.headersSent) sendJson(response, 500, { error: String(error) });
      else response.end();
    }
  });
}

export function sendJson(response, status, body) {
  response.writeHead(status, { 'content-type': 'application/json' });
  response.end(JSON.stringify(body));
}

if (import.meta.main) {
  createApp(await loadRoutes()).listen(Number(process.env.PORT ?? DEFAULT_PORT));
}
