import { mkdirSync, readFileSync } from 'node:fs';
import { readdir, readFile } from 'node:fs/promises';
import https from 'node:https';
import type { TLSSocket } from 'node:tls';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { ClassifierApi, ClassifierModel, ClassifierQuestion } from '@earendil-works/pi-ai';
import { builtinModels } from '@earendil-works/pi-ai/providers/all';
import { FEATURE_PATTERN, isRepository, runGit } from './coder.ts';
import { parseModelSpec } from './model.ts';

const PORT = 8443;
const TLS_DIR = '/tls';
const SCENARIO_DIR = '/data/scenarios';
const TLS_RELOAD_INTERVAL_MS = 3_600_000;
const REQUEST_TIMEOUT_MS = 30_000;
const MAX_BODY_CHARS = 8_000;
const CONFIDENCE_FLOOR = 0.7;
const SANDBOX_ADDRESS = /^sb-[a-z0-9-]+\.sandboxes\.svc:8080$/;
const HTTP_OK = 200;
const HTTP_BAD_REQUEST = 400;
const HTTP_FORBIDDEN = 403;
const HTTP_NOT_FOUND = 404;
const HTTP_UNPROCESSABLE = 422;

export type Scenario = {
  behaviour: string;
  request: { method?: string; path: string; headers?: Record<string, string>; body?: string };
  expect: string;
};
export type Outcome = 'pass' | 'fail' | 'unsure';
type Observed = { status: number; contentType: string; body: string } | { error: string };
type Classifier = ClassifierModel<ClassifierApi>;

const podName = process.env.POD_NAME ?? '';
const role = podName.replace(/-\d+$/, '');
const models = builtinModels();

const QUESTION: ClassifierQuestion = {
  type: 'bool',
  instructions: 'An acceptance test sent `request` to a web application and observed `response`. Does the response '
    + 'show the behaviour described in `expected`? Judge only from the status, content type and body shown. A '
    + 'partly correct answer, an error page, an empty body, or the expected value appearing in another context '
    + 'does not show it. A wording difference that keeps the meaning, such as letter case or surrounding '
    + 'whitespace, does not matter unless `expected` asks for exact text.',
  criteria: { true: 'The response shows the expected behaviour', false: 'The response does not show it' },
};

if (import.meta.main) main();

function main(): void {
  const scenariosUrl = required('SCENARIOS_REPO_URL');
  const callers = new Set(required('CALLERS').split(',').map((callerRole) => new RegExp(`^${callerRole}-\\d+$`)));
  const classifier = classifierFromEnv();
  mkdirSync(SCENARIO_DIR, { recursive: true });
  const server = https.createServer({ ...tlsOptions(), requestCert: true, rejectUnauthorized: true }, (request, response) =>
    void handle(request, response, callers, scenariosUrl, classifier).catch((error) => reply(response, HTTP_BAD_REQUEST, { error: String(error) })));
  server.listen(PORT, () => log('started', { port: PORT, model: required('MODEL') }));
  setInterval(() => server.setSecureContext(tlsOptions()), TLS_RELOAD_INTERVAL_MS);
  process.on('SIGTERM', () => server.close(() => process.exit(0)));
}

async function handle(request: IncomingMessage, response: ServerResponse, callers: Set<RegExp>, scenariosUrl: string, classifier: Classifier) {
  const caller = String((request.socket as TLSSocket).getPeerCertificate().subject?.CN);
  if (![...callers].some((pattern) => pattern.test(caller))) return reply(response, HTTP_FORBIDDEN, { error: `caller ${caller} refused` });
  if (request.method !== 'POST' || request.url !== '/verdicts') return reply(response, HTTP_NOT_FOUND, { error: 'POST /verdicts only' });
  const { feature, address } = JSON.parse(await readBody(request)) as { feature?: string; address?: string };
  if (!feature || !FEATURE_PATTERN.test(feature)) return reply(response, HTTP_BAD_REQUEST, { error: `feature must match ${FEATURE_PATTERN.source}` });
  if (!address || !SANDBOX_ADDRESS.test(address)) return reply(response, HTTP_BAD_REQUEST, { error: 'address must be a sandbox address' });
  try {
    const scenarios = await loadScenarios(scenariosUrl, feature);
    if (scenarios.length === 0) return reply(response, HTTP_UNPROCESSABLE, { error: `no scenarios for feature ${feature}` });
    const verdict = await judgeScenarios(scenarios, address, classifier);
    log('verdict', { caller, feature, address, ...verdict });
    reply(response, HTTP_OK, verdict);
  } catch (error) {
    log('judging failed', { feature, error: String(error) });
    reply(response, HTTP_UNPROCESSABLE, { error: String(error) });
  }
}

// Scenarios run in file order, one at a time, because a later one may depend on state an earlier one created.
export async function judgeScenarios(scenarios: Scenario[], address: string, classifier: Classifier) {
  const results: { behaviour: string; outcome: Outcome }[] = [];
  for (const scenario of scenarios) {
    const observed = await send(address, scenario.request);
    results.push({ behaviour: scenario.behaviour, outcome: await decide(scenario, observed, classifier) });
  }
  return summarise(results);
}

export function summarise(results: { behaviour: string; outcome: Outcome }[]) {
  const named = (outcome: Outcome) => results.filter((result) => result.outcome === outcome).map((result) => result.behaviour);
  const failed = named('fail');
  const unsure = named('unsure');
  const verdict: Outcome = failed.length ? 'fail' : unsure.length ? 'unsure' : 'pass';
  return { verdict, passed: named('pass').length, failed, unsure };
}

async function send(address: string, request: Scenario['request']): Promise<Observed> {
  try {
    const response = await fetch(`http://${address}${request.path}`, {
      method: request.method ?? 'GET',
      headers: request.headers,
      body: request.body,
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    const body = (await response.text()).slice(0, MAX_BODY_CHARS);
    return { status: response.status, contentType: response.headers.get('content-type') ?? '', body };
  } catch (error) {
    return { error: String(error) };
  }
}

async function decide(scenario: Scenario, observed: Observed, classifier: Classifier): Promise<Outcome> {
  if ('error' in observed) return 'fail';
  const state = { request: scenario.request, response: observed, expected: scenario.expect };
  const result = await models.classify(classifier, { state, questions: { shows: QUESTION } });
  const answer = result.answers.shows;
  if (result.stopReason !== 'stop' || answer?.type !== 'bool') throw new Error(`classifier: ${result.errorMessage ?? result.stopReason}`);
  return outcomeOf(answer.probability);
}

export function classifierFromEnv(): Classifier {
  const { provider, modelId } = parseModelSpec(required('MODEL'));
  const classifier = models.getModelOfType('classifier', provider, modelId);
  if (!classifier) throw new Error(`no classifier model ${provider}/${modelId}`);
  return classifier;
}

export function outcomeOf(probability: number): Outcome {
  if (probability >= CONFIDENCE_FLOOR) return 'pass';
  if (probability <= 1 - CONFIDENCE_FLOOR) return 'fail';
  return 'unsure';
}

// Concurrent verdicts share one scenarios checkout; overlapping fetch and reset collide on git's index lock.
let scenarioQueue: Promise<unknown> = Promise.resolve();

function loadScenarios(repoUrl: string, feature: string): Promise<Scenario[]> {
  const load = scenarioQueue.then(() => readScenarios(repoUrl, feature));
  scenarioQueue = load.catch(() => undefined);
  return load;
}

async function readScenarios(repoUrl: string, feature: string): Promise<Scenario[]> {
  const git = (args: string[]) => runGit(podName, SCENARIO_DIR, args);
  if (!(await isRepository(SCENARIO_DIR))) await git(['clone', '--config', 'core.symlinks=false', repoUrl, '.']);
  await git(['fetch', '--prune', 'origin']);
  await git(['reset', '--hard', 'origin/main']);
  const featureDir = `${SCENARIO_DIR}/${feature}`;
  const files = await readdir(featureDir).catch(() => [] as string[]);
  const jsonFiles = files.filter((file) => file.endsWith('.json')).sort();
  return Promise.all(jsonFiles.map(async (file) => parseScenario(file, await readFile(`${featureDir}/${file}`, 'utf8'))));
}

export function parseScenario(file: string, text: string): Scenario {
  const scenario = JSON.parse(text) as Scenario;
  const valid = typeof scenario.behaviour === 'string' && typeof scenario.expect === 'string'
    && typeof scenario.request?.path === 'string' && scenario.request.path.startsWith('/');
  if (!valid) throw new Error(`${file}: needs behaviour, expect and request.path starting with /`);
  return scenario;
}

function readBody(request: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    request.on('data', (chunk: Buffer) => chunks.push(chunk));
    request.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    request.on('error', reject);
  });
}

function reply(response: ServerResponse, status: number, body: object): void {
  response.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(body));
}

function tlsOptions() {
  return { key: readFileSync(`${TLS_DIR}/tls.key`), cert: readFileSync(`${TLS_DIR}/tls.crt`), ca: readFileSync(`${TLS_DIR}/ca.crt`) };
}

function required(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is required`);
  return value;
}

function log(event: string, fields: object = {}): void {
  console.log(JSON.stringify({ time: new Date().toISOString(), component: role, event, ...fields }));
}
