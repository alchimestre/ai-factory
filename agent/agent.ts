import { readFileSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { AgentCard } from '@a2a-js/sdk';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { createRegistry, Harness } from '@earendil-works/pi-durable';
import type { ConversationId } from '@earendil-works/pi-durable';
import { openNodeSqliteStorage } from '@earendil-works/pi-durable/storage/sqlite/node';
import { createDurableA2A, type Identity } from '@leocavalcante/pi-a2a/durable';
import { A2A_DOCUMENT_MAX_BODY_BYTES, a2aHttpHandler } from '@leocavalcante/pi-a2a/server';
import { advisorExtension, shouldUseAdvisor } from './advisor.ts';
import { extensionTools } from './extensions.ts';
import { coderEnv, coderExtension, FACTS_PATH, workingCopyFacts } from './coder.ts';
import { conversationKey, resumable, type IncomingMessage as IncomingA2AMessage } from './conversation.ts';
import { plannerExtension, plannerInstructions } from './planner.ts';
import { parseReviewMerge } from './reviewer.ts';
import { publishBrief, publishSkeleton, recordDesignRequest } from './publish-brief.ts';
import { questionsRoute } from './questions.ts';
import { quotaRoutes } from './quota.ts';
import { quotaExtension } from './quota-client.ts';
import { telemetryExtension } from './telemetry.ts';
import { contextCapTokens, factoryModels, parseModelSpec } from './model.ts';
import { CoderPool, codersOf } from './coder-pool.ts';
import { orchestratorExtension } from './orchestrator.ts';
import { callerName, createServer, DATA_DIR, HTTP_NOT_FOUND, HTTP_OK, listen, logger, PROMPT_DIR, required, useFactoryIdentity } from './service.ts';

const A2A_PORT = 8443;
// Must match EXTENSIONS_DIR in deploy/factory.ts.
const EXTENSIONS_DIR = process.env.EXTENSIONS_DIR ?? '/app/extensions';
const MAX_TOOL_ROUNDS = 200;
const PEER_MAX_TOOL_ROUNDS = 20;
const context = BACKGROUND_CONTEXT;

const podName = required('POD_NAME');
const role = podName.replace(/-\d+$/, '');
const log = logger(role);
const callerPattern = new RegExp(`^(${required('CALLERS').split(',').join('|')})-\\d+$`);
const model = parseModelSpec(required('MODEL'));
const models = factoryModels();
const catalogModel = models.getModel(model.provider, model.modelId);
if (!catalogModel) throw new Error(`no chat model ${model.provider}/${model.modelId}`);
const configuredContext = process.env.CONTEXT_TOKENS;
const contextTokens = contextCapTokens(configuredContext ? Number(configuredContext) : undefined, catalogModel.contextWindow);
const isCoder = role === 'coder';

useFactoryIdentity(podName);
const registry = createRegistry();
// Lesson distillation runs on the orchestrator's own model: always configured, unlike the optional advisor.
if (role === 'orchestrator') registry.install(orchestratorExtension(peersFromEnv(), report, undefined, undefined, undefined, models, model));
const quotaRoute = role === 'orchestrator' ? quotaRoutes(process.env.QUOTA, report) : undefined;
const designerUrl = process.env.DESIGNER_URL;
// The lookup runs only inside a tool call, after `harness` below is opened.
const conversationOf = (id: ConversationId, context: Parameters<typeof harness.conversation>[1]) => harness.conversation(id, context);
const designer = designerUrl ? { url: designerUrl, conversationOf } : undefined;
if (isCoder) registry.install(coderExtension(podName, required('CODE_REPO_URL'), required('CODER_URLS').split(','), conversationOf));
if (role === 'planner') registry.install(plannerExtension(required('ORCHESTRATOR_URL'), designer, conversationOf));
registry.install(telemetryExtension());
registry.install(quotaExtension(model.provider));
const advisorModel = process.env.ADVISOR_MODEL;
if (advisorModel && shouldUseAdvisor(role, advisorModel)) registry.install(advisorExtension(models, parseModelSpec(advisorModel), readFileSync(`${PROMPT_DIR}/advisor.md`, 'utf8')));
for (const { file, extension } of await extensionTools(EXTENSIONS_DIR, { role, podName })) {
  registry.install(extension);
  log('extension tools', { file, tools: extension.tools?.map((tool) => tool.name) });
}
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
  instructions: instructionsFor(readFileSync(`${PROMPT_DIR}/${isCoder ? 'coder' : role}.md`, 'utf8')),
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
const durableOptions = { harness, card: agentCard(), conversation: conversationFor, documents: true };
const a2a = a2aHttpHandler(
  createDurableA2A(durableOptions),
  { authenticate: callerOf, maxBodyBytes: A2A_DOCUMENT_MAX_BODY_BYTES },
);
const server = createServer(serve);
listen(server, A2A_PORT, () => log('started', { role, port: A2A_PORT, model: required('MODEL'), contextTokens }));
harness.resume();
process.on('SIGTERM', () => void shutdown());

async function serve(request: IncomingMessage, response: ServerResponse): Promise<void> {
  if (request.method === 'GET' && request.url === '/usage' && callerOf(request)) {
    response.writeHead(HTTP_OK, { 'Content-Type': 'application/json' }).end(JSON.stringify(await harness.usage(context)));
    return;
  }
  if (isCoder && request.method === 'GET' && request.url === FACTS_PATH && callerOf(request)) {
    response.writeHead(HTTP_OK, { 'Content-Type': 'text/plain' }).end(await workingCopyFacts(podName));
    return;
  }
  if (role === 'orchestrator' && request.method === 'POST' && request.url === '/plan/brief') return publishBrief(request, response);
  if (role === 'orchestrator' && request.method === 'POST' && request.url === '/plan/skeleton') return publishSkeleton(request, response);
  if (role === 'orchestrator' && request.method === 'POST' && request.url === '/plan/design-requested') return recordDesignRequest(request, response);
  if (role === 'orchestrator' && await questionsRoute(request, response)) return;
  if (quotaRoute && await quotaRoute(request, response)) return;
  if (await a2a(request, response)) return;
  response.writeHead(HTTP_NOT_FOUND).end();
}

function instructionsFor(prompt: string): string {
  return role === 'planner' ? plannerInstructions(prompt, Boolean(process.env.DESIGNER_URL)) : prompt;
}

function callerOf(request: IncomingMessage): string | undefined {
  const caller = callerName(request);
  if (caller && callerPattern.test(caller)) return caller;
  log('caller refused', { caller });
  return undefined;
}

// A coder keeps one conversation per feature for the orchestrator; peer questions always start fresh.
const featureConversations = new Map<string, Awaited<ReturnType<typeof harness.createConversation>>>();

async function conversationFor(identity: Identity, request: { reason: 'send' | 'adopt'; message?: IncomingA2AMessage }) {
  if (request.reason === 'adopt') return root;
  const fromPeer = isCoder && /^coder-\d+$/.test(identity.userId);
  const key = isCoder ? conversationKey(identity.userId, request.message) : undefined;
  log('conversation', { caller: identity.userId, key });
  const kept = key && resumable(key) ? featureConversations.get(key) : undefined;
  if (kept) return kept;
  const base = fromPeer ? peerAgent : agent;
  const created = await harness.createConversation({ ownership: { kind: 'ownerless' }, agent: base }, context);
  if (key && resumable(key)) featureConversations.set(key, created);
  return created;
}

function agentCard(): AgentCard {
  return AgentCard.fromJSON({
    name: podName,
    description: `${role} agent of the software factory`,
    version: '1.0.0',
    supportedInterfaces: [
      { url: `${required('AGENT_URL')}/a2a`, protocolBinding: 'JSONRPC', protocolVersion: '1.0' },
    ],
    capabilities: { streaming: true },
    defaultInputModes: ['text/plain', 'text/markdown'],
    defaultOutputModes: ['text/plain'],
    skills: [{ id: role, name: role, description: `Work as the factory's ${role}`, tags: [role] }],
  });
}

async function shutdown(): Promise<void> {
  log('stopping');
  server.closeAllConnections();
  server.close();
  await harness.close(context);
  process.exit(0);
}

function coderPool(variable: string): CoderPool {
  return new CoderPool(codersOf(required(variable).split(',')));
}

function peersFromEnv() {
  return {
    coders: coderPool('CODER_URLS'),
    plannerUrl: required('PLANNER_URL'),
    reviewerUrl: required('REVIEWER_URL'),
    integratorUrl: required('INTEGRATOR_URL'),
    judgeUrl: required('JUDGE_URL'),
    launcherUrl: required('LAUNCHER_URL'),
    codeRepo: required('CODE_REPO_URL'),
    observer: required('SANDBOX_OBSERVER'),
    reviewMerge: parseReviewMerge(process.env.REVIEW_MERGE),
  };
}

// Model-written findings stay out of the logs.
function report(event: string, fields: object = {}): void {
  const { findings, ...rest } = fields as { findings?: string };
  log(event, findings === undefined ? rest : { ...rest, findings: `${findings.length} characters` });
}
