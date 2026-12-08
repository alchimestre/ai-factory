import { readFileSync } from 'node:fs';
import https from 'node:https';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { TLSSocket } from 'node:tls';

export const TLS_DIR = '/tls';
const TLS_RELOAD_INTERVAL_MS = 3_600_000;
export const HTTP_OK = 200;
export const HTTP_BAD_REQUEST = 400;
export const HTTP_FORBIDDEN = 403;
export const HTTP_NOT_FOUND = 404;

type Handler = (request: IncomingMessage, response: ServerResponse, caller: string) => Promise<void>;

// Serves `handler` over mTLS to pods whose certificate CN is `<role>-<n>` for one of the `callerRoles`.
export function serveMtls(port: number, callerRoles: string[], handler: Handler, onStart: () => void): void {
  const callers = callerRoles.map((callerRole) => new RegExp(`^${callerRole}-\\d+$`));
  const server = https.createServer({ ...tlsOptions(), requestCert: true, rejectUnauthorized: true }, (request, response) => {
    const caller = String((request.socket as TLSSocket).getPeerCertificate().subject?.CN);
    if (!callers.some((pattern) => pattern.test(caller))) return reply(response, HTTP_FORBIDDEN, { error: `caller ${caller} refused` });
    void handler(request, response, caller).catch((error) => reply(response, HTTP_BAD_REQUEST, { error: String(error) }));
  });
  server.listen(port, onStart);
  setInterval(() => server.setSecureContext(tlsOptions()), TLS_RELOAD_INTERVAL_MS);
  process.on('SIGTERM', () => server.close(() => process.exit(0)));
}

export function readBody(request: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    request.on('data', (chunk: Buffer) => chunks.push(chunk));
    request.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    request.on('error', reject);
  });
}

export function reply(response: ServerResponse, status: number, body: object): void {
  response.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(body));
}

export function required(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is required`);
  return value;
}

export function tlsOptions() {
  return { key: readFileSync(`${TLS_DIR}/tls.key`), cert: readFileSync(`${TLS_DIR}/tls.crt`), ca: readFileSync(`${TLS_DIR}/ca.crt`) };
}

export function logger(component: string) {
  return (event: string, fields: object = {}): void => {
    console.log(JSON.stringify({ time: new Date().toISOString(), component, event, ...fields }));
  };
}
