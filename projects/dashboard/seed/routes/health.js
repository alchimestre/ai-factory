import { sendJson } from '../server.js';

export function route(request, response, url) {
  if (request.method !== 'GET' || url.pathname !== '/api/health') return false;
  sendJson(response, 200, { ok: true });
  return true;
}
