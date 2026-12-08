import { readFileSync } from 'node:fs';
import https from 'node:https';
import { checkServerIdentity, rootCertificates, type PeerCertificate, type TLSSocket } from 'node:tls';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { AgentCard } from '@a2a-js/sdk';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { createModels, createProvider, type Model } from '@earendil-works/pi-ai';
import { openAICompletionsApi } from '@earendil-works/pi-ai/api/openai-completions.lazy';
import { createRegistry, Harness } from '@earendil-works/pi-durable';
import { openNodeSqliteStorage } from '@earendil-works/pi-durable/storage/sqlite/node';
import { createDurableA2A, type Identity } from '@leocavalcante/pi-a2a/durable';
import { a2aHttpHandler } from '@leocavalcante/pi-a2a/server';
import { Agent, setGlobalDispatcher } from 'undici';
import { coderEnv, coderExtension } from './coder.ts';
import { orchestratorExtension } from './orchestrator.ts';

const A2A_PORT = 8443;
const TLS_RELOAD_INTERVAL_MS = 3_600_000;
const MODEL_MAX_TOKENS = 32_000;
const HTTP_NOT_FOUND = 404;
const TLS_DIR = '/tls';
const DATA_DIR = '/data';
const PROMPT_DIR = '/prompts';
const MAX_TOOL_ROUNDS = 200;
const MODEL_PROVIDER = 'factory-model';
const context = BACKGROUND_CONTEXT;

const podName = required('POD_NAME');
const role = podName.replace(/-\d+$/, '');
const callerPattern = new RegExp(`^(${required('CALLERS').split(',').join('|')})-\\d+$`);
const model = modelFromEnv();
const isCoder = role === 'coder';

setOutboundDispatcher();
const registry = createRegistry();
if (isCoder) registry.install(coderExtension(podName, required('CODE_REPO_URL')));
if (role === 'orchestrator') registry.install(orchestratorExtension(peersFromEnv(), log));
const harness = await Harness.open(
  await openNodeSqliteStorage(`${DATA_DIR}/agent.sqlite`),
  {
    models: modelsFor(model),
    registry,
    env: isCoder ? coderEnv : undefined,
    onReport: (report) => log('report', { kind: report.kind, error: String(report.error) }),
  },
  context,
);
const agent = {
  model: { provider: model.provider, modelId: model.id },
  instructions: readFileSync(`${PROMPT_DIR}/${role}.md`, 'utf8'),
  maxTurns: MAX_TOOL_ROUNDS,
};
const root = await harness.root(context, { agent });
const a2a = a2aHttpHandler(
  createDurableA2A({ harness, card: agentCard(), conversation: conversationFor }),
  { authenticate: callerOf },
);
const server = https.createServer({ ...tlsOptions(), requestCert: true, rejectUnauthorized: true }, serve);
server.listen(A2A_PORT, () => log('started', { role, port: A2A_PORT, model: model.id }));
setInterval(() => {
  server.setSecureContext(tlsOptions());
  setOutboundDispatcher();
}, TLS_RELOAD_INTERVAL_MS);
harness.resume();
process.on('SIGTERM', () => void shutdown());

async function serve(request: IncomingMessage, response: ServerResponse): Promise<void> {
  if (await a2a(request, response)) return;
  response.writeHead(HTTP_NOT_FOUND).end();
}

function callerOf(request: IncomingMessage): string | undefined {
  const commonName = (request.socket as TLSSocket).getPeerCertificate().subject?.CN;
  const caller = typeof commonName === 'string' ? commonName : undefined;
  if (caller && callerPattern.test(caller)) return caller;
  log('caller refused', { caller: commonName });
  return undefined;
}

async function conversationFor(identity: Identity, request: { reason: 'send' | 'adopt' }) {
  if (request.reason === 'adopt') return root;
  log('conversation', { caller: identity.userId });
  return harness.createConversation({ ownership: { kind: 'ownerless' }, agent }, context);
}

function agentCard(): AgentCard {
  return AgentCard.fromJSON({
    name: podName,
    description: `${role} agent of the software factory`,
    version: '1.0.0',
    supportedInterfaces: [
      { url: `https://${podName}.${role}.agents.svc:${A2A_PORT}/a2a`, protocolBinding: 'JSONRPC', protocolVersion: '1.0' },
    ],
    capabilities: { streaming: true },
    defaultInputModes: ['text/plain'],
    defaultOutputModes: ['text/plain'],
    skills: [{ id: role, name: role, description: `Work as the factory's ${role}`, tags: [role] }],
  });
}

function modelFromEnv(): Model<'openai-completions'> {
  return {
    id: required('MODEL_ID'),
    name: required('MODEL_ID'),
    api: 'openai-completions',
    provider: MODEL_PROVIDER,
    baseUrl: required('MODEL_BASE_URL'),
    reasoning: false,
    input: ['text'],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: Number(required('MODEL_CONTEXT_WINDOW')),
    maxTokens: MODEL_MAX_TOKENS,
  };
}

function modelsFor(selected: Model<'openai-completions'>) {
  const apiKey = required('MODEL_API_KEY');
  const models = createModels();
  models.setProvider(createProvider({
    id: MODEL_PROVIDER,
    name: 'Factory model server',
    baseUrl: selected.baseUrl,
    auth: { apiKey: { name: 'Model server key', resolve: async () => ({ auth: { apiKey } }) } },
    models: [selected],
    api: openAICompletionsApi(),
  }));
  return models;
}

// Outbound calls present the pod certificate, so peers and the launcher know the caller.
// shortcut: the model server's self-signed certificate names another host, so it is pinned by file and its name
// checked against MODEL_TLS_NAME; drop this once the certificate carries the service name.
function setOutboundDispatcher(): void {
  const modelHost = new URL(required('MODEL_BASE_URL')).hostname;
  const expectedName = required('MODEL_TLS_NAME');
  const modelCa = readFileSync(required('MODEL_CA_FILE'), 'utf8');
  const { key, cert, ca } = tlsOptions();
  setGlobalDispatcher(new Agent({
    connect: {
      key,
      cert,
      ca: [...rootCertificates, modelCa, ca.toString('utf8')],
      checkServerIdentity: (host: string, peer: PeerCertificate) =>
        checkServerIdentity(host === modelHost ? expectedName : host, peer),
    },
  }));
}

function tlsOptions() {
  return { key: readFileSync(`${TLS_DIR}/tls.key`), cert: readFileSync(`${TLS_DIR}/tls.crt`), ca: readFileSync(`${TLS_DIR}/ca.crt`) };
}

async function shutdown(): Promise<void> {
  log('stopping');
  server.closeAllConnections();
  server.close();
  await harness.close(context);
  process.exit(0);
}

function required(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is not set`);
  return value;
}

function peersFromEnv() {
  return {
    coderUrl: required('CODER_URL'),
    judgeUrl: required('JUDGE_URL'),
    launcherUrl: required('LAUNCHER_URL'),
    observer: new URL(required('JUDGE_URL')).hostname.split('.')[0],
  };
}

function log(event: string, fields: object = {}): void {
  console.log(JSON.stringify({ time: new Date().toISOString(), component: role, event, ...fields }));
}
