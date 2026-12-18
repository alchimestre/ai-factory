// The one in-cluster Kubernetes client: the launcher and the viewer read and write the cluster API through it.
import { readFileSync } from 'node:fs';
import type { ClientRequest, IncomingMessage } from 'node:http';
import https from 'node:https';

// Only Node's own modules are imported here: the viewer, which ships as a few loose files, reads the cluster through this file.
const HTTP_OK = 200;
const HTTP_CONFLICT = 409;
const SERVICE_ACCOUNT_DIR = '/var/run/secrets/kubernetes.io/serviceaccount';
// Not a status: the first one that is an error for a Kubernetes answer.
const HTTP_REDIRECT_START = 300;

export interface KubeOptions {
  // Refuse a response larger than this many bytes. Without it, the response is read in full.
  maxBytes?: number;
}

// Raised when a response passes `maxBytes`; the rest of it is not read.
export class KubeResponseTooLarge extends Error {}

// A non-2xx answer: `message` is the one the API gave (or "kubernetes answered <status>"), `text` the whole body.
export class KubeStatusError extends Error {
  status: number;
  text: string;
  constructor(status: number, text: string) {
    super(messageIn(text) ?? `kubernetes answered ${status}`);
    this.status = status;
    this.text = text;
  }
}

type Connect = (method: string, path: string, headers: Record<string, string>, onResponse: (response: IncomingMessage) => void) => ClientRequest;
interface Fakes {
  request(method: string, path: string, body?: unknown, opts?: KubeOptions): Promise<unknown>;
  text(path: string, opts?: KubeOptions): Promise<string>;
}

let connect: Connect = connectInCluster;
let fakes: Fakes | undefined;
type ReadFile = (path: string) => Buffer;
let replacedReader: ReadFile | undefined;
// The default is looked up on each call, so a test that mocks node:fs is seen.
const readFile: ReadFile = (path) => (replacedReader ?? readFileSync)(path);
// The CA certificate does not change while the process runs; the token does, so it is never cached.
let cachedCa: Buffer | undefined;

// Tests replace the file reader (and put it back with no argument); the CA cache starts empty again.
export function useKubeFileReader(replacement?: ReadFile): void {
  replacedReader = replacement;
  cachedCa = undefined;
}

// Tests replace the connection to the API server (and put it back with no argument).
export function useKubeConnection(replacement?: Connect): void {
  connect = replacement ?? connectInCluster;
}

// Tests replace whole calls, so no connection is made (and put them back with no argument).
export function useKubeFakes(replacement?: Fakes): void {
  fakes = replacement;
}

// The JSON the API answers with: `{}` for an empty body.
export function kubeRequest(method: string, path: string, body?: unknown, opts: KubeOptions = {}): Promise<unknown> {
  if (fakes) return fakes.request(method, path, body, opts);
  return send(method, path, body, opts).then((text) => JSON.parse(text || '{}'));
}

// A GET read as plain text, such as a pod's log.
export function kubeText(path: string, opts: KubeOptions = {}): Promise<string> {
  if (fakes) return fakes.text(path, opts);
  return send('GET', path, undefined, opts);
}

// A POST that treats an object that already exists as created.
export async function createOrKeep(path: string, body: unknown): Promise<void> {
  await kubeRequest('POST', path, body).catch((error: { status?: number }) => {
    if (error.status !== HTTP_CONFLICT) throw error;
  });
}

// A GET whose response the caller reads as it arrives, such as a followed log.
export function kubeStream(path: string, onResponse: (response: IncomingMessage) => void): ClientRequest {
  const request = connect('GET', path, {}, onResponse);
  request.end();
  return request;
}

function send(method: string, path: string, body: unknown, opts: KubeOptions): Promise<string> {
  return new Promise((resolve, reject) => {
    const headers: Record<string, string> = body === undefined ? {} : { 'Content-Type': 'application/json' };
    const request = connect(method, path, headers, (response) => {
      const read = opts.maxBytes === undefined ? readAll(response) : readCapped(response, opts.maxBytes);
      read.then((text) => {
        const status = response.statusCode ?? HTTP_OK;
        if (status < HTTP_REDIRECT_START) return resolve(text);
        reject(new KubeStatusError(status, text));
      }, reject);
    });
    request.on('error', reject);
    request.end(body === undefined ? undefined : JSON.stringify(body));
  });
}

function readAll(response: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    response.on('data', (chunk: Buffer) => chunks.push(chunk));
    response.on('error', reject);
    response.on('end', () => resolve(Buffer.concat(chunks).toString()));
  });
}

function readCapped(response: IncomingMessage, max: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    response.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > max) {
        chunks.length = 0;
        response.destroy();
        return reject(new KubeResponseTooLarge(`the response exceeded ${max} bytes`));
      }
      chunks.push(chunk);
    });
    response.on('error', reject);
    response.on('end', () => resolve(Buffer.concat(chunks).toString()));
  });
}

function messageIn(text: string): string | undefined {
  try {
    return JSON.parse(text || '{}')?.message;
  } catch {
    return undefined;
  }
}

function connectInCluster(method: string, path: string, headers: Record<string, string>, onResponse: (response: IncomingMessage) => void): ClientRequest {
  const options = {
    method,
    host: process.env.KUBERNETES_SERVICE_HOST,
    port: process.env.KUBERNETES_SERVICE_PORT,
    path,
    ca: (cachedCa ??= readFile(`${SERVICE_ACCOUNT_DIR}/ca.crt`)),
    headers: { Authorization: `Bearer ${readFile(`${SERVICE_ACCOUNT_DIR}/token`).toString('utf8')}`, ...headers },
  };
  return https.request(options, onResponse);
}
