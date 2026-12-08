import { readFileSync } from 'node:fs';
import https from 'node:https';
import { rootCertificates, type TLSSocket } from 'node:tls';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { AgentCard } from '@a2a-js/sdk';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { builtinModels } from '@earendil-works/pi-ai/providers/all';
import { createRegistry, Harness } from '@earendil-works/pi-durable';
import { openNodeSqliteStorage } from '@earendil-works/pi-durable/storage/sqlite/node';
import { createDurableA2A, type Identity } from '@leocavalcante/pi-a2a/durable';
import { a2aHttpHandler } from '@leocavalcante/pi-a2a/server';
import { Agent, setGlobalDispatcher } from 'undici';
import { advisorExtension } from './advisor.ts';
import { coderEnv, coderExtension, workingDiff } from './coder.ts';
import { emit, telemetryExtension, tunedModel, type Role } from './dashboard.ts';
import { contextCapTokens, parseModelSpec } from './model.ts';
import { CoderPool, orchestratorExtension } from './orchestrator.ts';

const A2A_PORT = 8443;
const TLS_RELOAD_INTERVAL_MS = 3_600_000;
const HTTP_OK = 200;
const HTTP_NOT_FOUND = 404;
const TLS_DIR = '/tls';
const DATA_DIR = '/data';
const PROMPT_DIR = '/prompts';
const MAX_TOOL_ROUNDS = 200;
const PEER_MAX_TOOL_ROUNDS = 20;
const context = BACKGROUND_CONTEXT;

const podName = required('POD_NAME');
const role = podName.replace(/-\d+$/, '');
const callerPattern = new RegExp(`^(${required('CALLERS').split(',').join('|')})-\\d+$`);
const model = parseModelSpec(required('MODEL'));
const models = builtinModels();
const catalogModel = models.getModel(model.provider, model.modelId);
if (!catalogModel) throw new Error(`no chat model ${model.provider}/${model.modelId}`);
const configuredContext = process.env.CONTEXT_TOKENS;
const contextTokens = contextCapTokens(configuredContext ? Number(configuredContext) : undefined, catalogModel.contextWindow);
const isCoder = role === 'coder';

setOutboundDispatcher();
const registry = createRegistry();
if (isCoder) registry.install(coderExtension(podName, required('CODE_REPO_URL'), required('NAMESPACE')));
if (role === 'orchestrator') registry.install(orchestratorExtension(peersFromEnv(), report));
registry.install(telemetryExtension(isCoder ? () => workingDiff(podName) : undefined));
registry.install(advisorExtension(models, parseModelSpec(required('ADVISOR_MODEL')), readFileSync(`${PROMPT_DIR}/advisor.md`, 'utf8')));
const harness = await Harness.open(
  await openNodeSqliteStorage(`${DATA_DIR}/agent.sqlite`),
  {
    models,
    registry,
    env: isCoder ? coderEnv : undefined,
    onReport: (report) => log('report', { kind: report.kind, error: String(report.error) }),
  },
  context,
);
const agent = {
  model: { provider: model.provider, modelId: model.modelId },
  thinkingLevel: model.thinkingLevel,
  compaction: { reserveTokens: Math.max(catalogModel.contextWindow - contextTokens, catalogModel.maxTokens) },
  instructions: readFileSync(`${PROMPT_DIR}/${isCoder ? 'coder' : role}.md`, 'utf8'),
  maxTurns: MAX_TOOL_ROUNDS,
};
// Another coder's question runs beside this coder's own work, on the same working copy, so it gets read-only tools.
const peerAgent = {
  ...agent,
  instructions: readFileSync(`${PROMPT_DIR}/peer.md`, 'utf8'),
  // createConversation reads each tool's `name`; bare strings are stored as undefined and the conversation fails.
  tools: ['git_status', 'list_files', 'read'].map((name) => ({ name })),
  maxTurns: PEER_MAX_TOOL_ROUNDS,
};
const root = await harness.root(context, { agent });
const a2a = a2aHttpHandler(
  createDurableA2A({ harness, card: agentCard(), conversation: conversationFor }),
  { authenticate: callerOf },
);
const server = https.createServer({ ...tlsOptions(), requestCert: true, rejectUnauthorized: true }, serve);
server.listen(A2A_PORT, () => log('started', { role, port: A2A_PORT, model: required('MODEL'), contextTokens }));
setInterval(() => {
  server.setSecureContext(tlsOptions());
  setOutboundDispatcher();
}, TLS_RELOAD_INTERVAL_MS);
harness.resume();
process.on('SIGTERM', () => void shutdown());

async function serve(request: IncomingMessage, response: ServerResponse): Promise<void> {
  if (request.method === 'GET' && request.url === '/usage' && callerOf(request)) {
    response.writeHead(HTTP_OK, { 'Content-Type': 'application/json' }).end(JSON.stringify(await harness.usage(context)));
    return;
  }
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
  const fromPeer = isCoder && /^coder-\d+$/.test(identity.userId);
  const base = fromPeer ? peerAgent : agent;
  return harness.createConversation({ ownership: { kind: 'ownerless' }, agent: await tuned(base) }, context);
}

// Only the model and thinking level are tunable.
async function tuned<T extends typeof agent>(base: T): Promise<T> {
  const spec = await tunedModel(role as Role, model, models);
  if (spec === model) return base;
  log('tuned', { model: `${spec.provider}/${spec.modelId}`, thinkingLevel: spec.thinkingLevel });
  return { ...base, model: { provider: spec.provider, modelId: spec.modelId }, thinkingLevel: spec.thinkingLevel };
}

function agentCard(): AgentCard {
  return AgentCard.fromJSON({
    name: podName,
    description: `${role} agent of the software factory`,
    version: '1.0.0',
    supportedInterfaces: [
      { url: `https://${podName}.${role}.${required('NAMESPACE')}.svc:${A2A_PORT}/a2a`, protocolBinding: 'JSONRPC', protocolVersion: '1.0' },
    ],
    capabilities: { streaming: true },
    defaultInputModes: ['text/plain'],
    defaultOutputModes: ['text/plain'],
    skills: [{ id: role, name: role, description: `Work as the factory's ${role}`, tags: [role] }],
  });
}

// Outbound calls present the pod certificate, so peers and the launcher know the caller.
function setOutboundDispatcher(): void {
  const { key, cert, ca } = tlsOptions();
  setGlobalDispatcher(new Agent({ connect: { key, cert, ca: [...rootCertificates, ca.toString('utf8')] } }));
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

function coderPool(variable: string): CoderPool {
  return new CoderPool(required(variable).split(','));
}

function peersFromEnv() {
  return {
    coders: coderPool('CODER_URLS'),
    plannerUrl: required('PLANNER_URL'),
    reviewerUrl: required('REVIEWER_URL'),
    integratorUrl: required('INTEGRATOR_URL'),
    judgeUrl: required('JUDGE_URL'),
    launcherUrl: required('LAUNCHER_URL'),
    observer: new URL(required('JUDGE_URL')).hostname.split('.')[0],
  };
}

// The dashboard gets every field; the log keeps a copy without model-written text.
function report(event: string, fields: object = {}): void {
  const { findings, ...loggable } = fields as { findings?: string };
  emit('status', { event, ...fields }, (fields as { feature?: string }).feature);
  log(event, findings === undefined ? loggable : { ...loggable, findings: `${findings.length} characters, on the dashboard` });
}

function log(event: string, fields: object = {}): void {
  console.log(JSON.stringify({ time: new Date().toISOString(), component: role, event, ...fields }));
}
