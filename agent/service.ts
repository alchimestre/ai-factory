import { readFileSync } from 'node:fs';
import { timingSafeEqual } from 'node:crypto';
import http from 'node:http';
import https from 'node:https';
import type { IncomingHttpHeaders, IncomingMessage, RequestListener, ServerResponse } from 'node:http';
import { rootCertificates, type TLSSocket } from 'node:tls';
import { Agent, type Dispatcher, setGlobalDispatcher } from 'undici';

export const TLS_DIR = '/tls';
export const DATA_DIR = process.env.DATA_DIR ?? '/data';
export const PROMPT_DIR = process.env.PROMPT_DIR ?? '/prompts';
const TLS_RELOAD_INTERVAL_MS = 3_600_000;
export const HTTP_OK = 200;
export const HTTP_BAD_REQUEST = 400;
export const HTTP_FORBIDDEN = 403;
export const HTTP_NOT_FOUND = 404;

// Set by the local binding: plain HTTP on loopback, the caller named in a header and proven by this shared token.
const FACTORY_TOKEN = process.env.FACTORY_TOKEN ?? '';
const CALLER_HEADER = 'x-factory-caller';
const TOKEN_HEADER = 'x-factory-token';
const LOOPBACK = '::1';
// Local agents are addressed as http://localhost:<port>; sandboxes (127.0.0.1) and model providers never are, so they never get the token.
const FACTORY_HOST = 'localhost';
// pi-a2a refuses plain HTTP unless told the endpoint is loopback, which only the local binding uses.
export const A2A_CONNECTION = { allowHttpLoopback: Boolean(FACTORY_TOKEN) };

type Handler = (request: IncomingMessage, response: ServerResponse, caller: string) => Promise<void>;
type Headers = Dispatcher.DispatchOptions['headers'];

// Serves `handler` to agents named `<role>-<n>` for one of the `callerRoles`.
export function serveCallers(port: number, callerRoles: string[], handler: Handler, onStart: () => void): void {
  const callers = callerRoles.map((callerRole) => new RegExp(`^${callerRole}-\\d+$`));
  const server = createServer((request, response) => {
    const caller = callerName(request) ?? 'unknown';
    if (!callers.some((pattern) => pattern.test(caller))) return reply(response, HTTP_FORBIDDEN, { error: `caller ${caller} refused` });
    void handler(request, response, caller).catch((error) => reply(response, HTTP_BAD_REQUEST, { error: String(error) }));
  });
  listen(server, port, onStart);
  process.on('SIGTERM', () => server.close(() => process.exit(0)));
}

// mTLS in a cluster; plain HTTP under the local binding.
export function createServer(handler: RequestListener): http.Server {
  if (FACTORY_TOKEN) return http.createServer(handler);
  const server = https.createServer({ ...tlsOptions(), requestCert: true, rejectUnauthorized: true }, handler);
  setInterval(() => server.setSecureContext(tlsOptions()), TLS_RELOAD_INTERVAL_MS);
  return server;
}

// LISTEN_PORT replaces `port` where agents share one host.
export function listen(server: http.Server, port: number, onStart: () => void): void {
  const listenPort = Number(process.env.LISTEN_PORT ?? port);
  if (FACTORY_TOKEN) server.listen(listenPort, LOOPBACK, onStart);
  else server.listen(listenPort, onStart);
}

// The calling agent: its certificate's common name, or under the local binding the name sent with the factory token.
export function callerName(request: IncomingMessage): string | undefined {
  if (!FACTORY_TOKEN) {
    const commonName = (request.socket as TLSSocket).getPeerCertificate().subject?.CN;
    return typeof commonName === 'string' ? commonName : undefined;
  }
  const { [TOKEN_HEADER]: token, [CALLER_HEADER]: caller } = request.headers as IncomingHttpHeaders & Record<string, string | undefined>;
  return typeof caller === 'string' && typeof token === 'string' && sameSecret(token, FACTORY_TOKEN) ? caller : undefined;
}

// Every outbound call of this process identifies it as `caller` to the factory's agents.
export function useFactoryIdentity(caller: string, options: Agent.Options = {}): void {
  if (FACTORY_TOKEN) {
    setGlobalDispatcher(new Agent(options).compose(withIdentity(caller)));
    return;
  }
  const presentCertificate = () => {
    const { key, cert, ca } = tlsOptions();
    setGlobalDispatcher(new Agent({ ...options, connect: { key, cert, ca: [...rootCertificates, ca.toString('utf8')] } }));
  };
  presentCertificate();
  setInterval(presentCertificate, TLS_RELOAD_INTERVAL_MS).unref();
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

function withIdentity(caller: string): Dispatcher.DispatcherComposeInterceptor {
  const identity = { [CALLER_HEADER]: caller, [TOKEN_HEADER]: FACTORY_TOKEN };
  return (dispatch) => (options, handler) => {
    if (new URL(String(options.origin)).hostname !== FACTORY_HOST) return dispatch(options, handler);
    return dispatch({ ...options, headers: withHeaders(options.headers, identity) }, handler);
  };
}

// Undici passes headers as a flat name/value list, an iterable of pairs or a record.
function withHeaders(headers: Headers, added: Record<string, string>): Headers {
  if (!headers) return added;
  if (Array.isArray(headers) && typeof headers[0] !== 'object') return [...headers, ...Object.entries(added).flat()];
  if (Symbol.iterator in headers) return [...(headers as Iterable<[string, string]>), ...Object.entries(added)];
  return { ...headers, ...added };
}

function sameSecret(given: string, expected: string): boolean {
  const givenBytes = Buffer.from(given);
  const expectedBytes = Buffer.from(expected);
  return givenBytes.length === expectedBytes.length && timingSafeEqual(givenBytes, expectedBytes);
}
