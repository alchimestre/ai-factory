import { readFileSync } from 'node:fs';
import { timingSafeEqual } from 'node:crypto';
import http from 'node:http';
import https from 'node:https';
import type { IncomingHttpHeaders, IncomingMessage, RequestListener, ServerResponse } from 'node:http';
import { rootCertificates, type TLSSocket } from 'node:tls';
import { Agent, type Dispatcher, getGlobalDispatcher, setGlobalDispatcher } from 'undici';
import type { Usage } from '@earendil-works/pi-ai';
import { reportSpend, spendOf, waitForQuota } from './quota-client.ts';
import { recordLlm, usageOf } from './telemetry.ts';

export const TLS_DIR = '/tls';
export const DATA_DIR = process.env.DATA_DIR ?? '/data';
export const PROMPT_DIR = process.env.PROMPT_DIR ?? '/prompts';
const TLS_RELOAD_INTERVAL_MS = 3_600_000;
export const HTTP_OK = 200;
export const HTTP_BAD_REQUEST = 400;
export const HTTP_UNAUTHORIZED = 401;
export const HTTP_FORBIDDEN = 403;
export const HTTP_NOT_FOUND = 404;
const HTTP_PAYLOAD_TOO_LARGE = 413;
const HTTP_INTERNAL_ERROR = 500;
export { HTTP_INTERNAL_ERROR };
export const HTTP_CREATED = 201;
export const HTTP_ACCEPTED = 202;
export const HTTP_METHOD_NOT_ALLOWED = 405;
export const HTTP_CONFLICT = 409;
export const HTTP_BAD_GATEWAY = 502;
export const HTTP_GATEWAY_TIMEOUT = 504;
export const MAX_BODY_BYTES = 10 * 1024 * 1024;

// What a handler throws for a request it refuses as malformed: missing or invalid fields, a body that is not JSON.
export class BadRequest extends Error {}

class BodyTooLarge extends Error {
  constructor() {
    super('request body too large');
  }
}

// deploy/local.ts gives each local agent a free port and tells every agent the assignment, as JSON {pod: port}, in this variable.
export const LOCAL_PORTS_ENV = 'LOCAL_PORTS';
const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1']);

// The agent a URL addresses: a cluster URL is <pod name>.<service>...; a local one is a loopback port, named by LOCAL_PORTS_ENV.
export function agentOf(url: string): string {
  const { hostname, port } = new URL(url);
  if (!LOCAL_HOSTS.has(hostname)) return hostname.split('.')[0];
  const ports = JSON.parse(process.env[LOCAL_PORTS_ENV] ?? '{}') as Record<string, number>;
  const pod = Object.entries(ports).find(([, assigned]) => assigned === Number(port));
  return pod ? pod[0] : port ? `local-${port}` : 'local';
}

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
    return handler(request, response, caller);
  });
  listen(server, port, onStart);
  process.on('SIGTERM', () => server.close(() => process.exit(0)));
}

// mTLS in a cluster; plain HTTP under the local binding. A handler that throws or rejects gets 400 (BadRequest, invalid JSON),
// 413 (body over the limit) or 500, unless its response has already started.
export function createServer(handler: RequestListener): http.Server {
  const guarded: RequestListener = (request, response) => {
    // Refused before the handler runs, so a route that never reads its body still answers 413.
    if (Number(request.headers['content-length']) > MAX_BODY_BYTES) return fail(response, new BodyTooLarge());
    void (async () => handler(request, response))().catch((error) => fail(response, error));
  };
  if (FACTORY_TOKEN) return http.createServer(guarded);
  const server = https.createServer({ ...tlsOptions(), requestCert: true, rejectUnauthorized: true }, guarded);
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

// The calling agent's name when it matches `pattern`. Otherwise the reply is written (401 with no caller, 403 when refused) and it is undefined.
export function requireCaller(request: IncomingMessage, response: ServerResponse, pattern: RegExp): string | undefined {
  const caller = callerName(request);
  if (caller === undefined) return void reply(response, HTTP_UNAUTHORIZED, { error: 'caller not authenticated' });
  if (!pattern.test(caller)) return void reply(response, HTTP_FORBIDDEN, { error: `caller ${caller} refused` });
  return caller;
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

// The factory dispatcher for one call that may wait up to `timeoutMs` for its response headers and between body chunks, past undici's 300 s defaults.
export function patientDispatcher(timeoutMs: number): Dispatcher {
  return getGlobalDispatcher().compose((dispatch) => (options, handler) => dispatch({ ...options, headersTimeout: timeoutMs, bodyTimeout: timeoutMs }, handler));
}

// Rejects with a 413 once the body is over MAX_BODY_BYTES: at once when Content-Length says so, else when the bytes received do.
export function readBody(request: IncomingMessage, limit = MAX_BODY_BYTES): Promise<string> {
  return new Promise((resolve, reject) => {
    if (Number(request.headers['content-length']) > limit) return reject(new BodyTooLarge());
    const chunks: Buffer[] = [];
    let received = 0;
    const onData = (chunk: Buffer) => {
      received += chunk.length;
      if (received > limit) {
        request.off('data', onData);
        request.pause();
        chunks.length = 0;
        return reject(new BodyTooLarge());
      }
      chunks.push(chunk);
    };
    request.on('data', onData);
    request.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    request.on('error', reject);
  });
}

// The body as a JSON object; anything else, an empty body included, is a BadRequest.
export async function readJson<T extends object>(request: IncomingMessage, limit = MAX_BODY_BYTES): Promise<Partial<T>> {
  let value: unknown;
  try {
    value = JSON.parse(await readBody(request, limit));
  } catch (error) {
    if (error instanceof SyntaxError) throw new BadRequest('request body is not valid JSON');
    throw error;
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new BadRequest('request body must be a JSON object');
  return value as Partial<T>;
}

export function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

// Runs `work` one task at a time, in submission order; a task starts once the one before it has settled, resolved or rejected.
export function serialize(): <T>(work: () => Promise<T>) => Promise<T> {
  let queue: Promise<unknown> = Promise.resolve();
  return <T>(work: () => Promise<T>): Promise<T> => {
    const run = queue.then(work);
    queue = run.catch(() => undefined);
    return run;
  };
}

// The one way to call a model: wait for the provider's quota, make the call, report its spend, log it. `call` rejects when the provider fails.
export async function meteredCall<A extends { usage?: Usage; stopReason: string }>(who: { provider: string; role: string; feature?: string; model: string | ((answer: A) => string) }, call: () => Promise<A>): Promise<A> {
  await waitForQuota(who.provider);
  const started = Date.now();
  const answer = await call();
  await reportSpend(who.provider, spendOf(answer.usage));
  const model = typeof who.model === 'string' ? who.model : who.model(answer);
  recordLlm({ role: who.role, provider: who.provider, model, stopReason: answer.stopReason, durationMs: Date.now() - started, ...usageOf(answer.usage) }, who.feature);
  return answer;
}

function fail(response: ServerResponse, error: unknown): void {
  if (response.headersSent || response.writableEnded) return console.error(error);
  const message = messageOf(error);
  if (error instanceof BodyTooLarge) {
    // Closing after the reply stops the client's remaining bytes from being read.
    response.setHeader('Connection', 'close');
    return reply(response, HTTP_PAYLOAD_TOO_LARGE, { error: message });
  }
  const malformed = error instanceof BadRequest || error instanceof SyntaxError;
  reply(response, malformed ? HTTP_BAD_REQUEST : HTTP_INTERNAL_ERROR, { error: message });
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
