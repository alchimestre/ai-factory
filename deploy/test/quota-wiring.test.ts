import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { parse, stringify } from 'yaml';
import { agentSpecs, type FactoryConfig } from '../roles.ts';

const FACTORY = fileURLToPath(new URL('../factory.ts', import.meta.url));
const FACTORIES = new URL('../../factories/', import.meta.url);
const parsed = parse(readFileSync(new URL('example.yaml', FACTORIES), 'utf8')) as { extensions: string[]; roles: { planner: { model: string } } };
const EXAMPLE = { ...parsed, extensions: parsed.extensions.map((dir) => fileURLToPath(new URL(dir, FACTORIES))) };

type Env = { name: string; value?: string }[];
type Document = { kind?: string; metadata?: { name: string }; spec?: { podSelector?: object; template?: { spec: { containers: { env: Env }[] } } } } | null;

function rendered(): Document[] {
  const file = join(mkdtempSync(join(tmpdir(), 'factory-')), 'factory.yaml');
  writeFileSync(file, stringify({ ...EXAMPLE, roles: { ...EXAMPLE.roles, designer: { model: EXAMPLE.roles.planner.model } } }));
  const result = spawnSync(process.execPath, [FACTORY, file], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  return result.stdout.split(/^---$/m).map((text) => parse(text) as Document);
}

const documents = rendered();
const envOf = (role: string): Env => documents.find((document) => document?.kind === 'StatefulSet' && document.metadata?.name === role)?.spec?.template?.spec.containers[0].env ?? [];
const get = (env: Env, name: string) => env.find((entry) => entry.name === name)?.value;
const MODEL_ROLES = ['planner', 'coder', 'judge', 'reviewer', 'designer'];
const ORCHESTRATOR = 'https://orchestrator-0.orchestrator.';

test('every model role is given the orchestrator address in the rendered manifests', () => {
  for (const role of MODEL_ROLES) {
    assert.match(get(envOf(role), 'ORCHESTRATOR_URL') ?? '', new RegExp(`^${ORCHESTRATOR.replaceAll('.', '\\.')}[^.]+\\.svc:\\d+$`), role);
  }
});

test('the orchestrator accepts every model role as a caller and keeps the operator', () => {
  const callers = (get(envOf('orchestrator'), 'CALLERS') ?? '').split(',');
  for (const role of [...MODEL_ROLES, 'operator']) assert.ok(callers.includes(role), role);
});

test('the integrator, which has no model, gets no orchestrator address', () => {
  assert.equal(get(envOf('integrator'), 'ORCHESTRATOR_URL'), undefined);
});

test('no network policy in the agents namespace restricts the model roles, so they reach the orchestrator port', () => {
  const selected = documents
    .filter((document) => document?.kind === 'NetworkPolicy')
    .map((document) => JSON.stringify((document?.spec?.podSelector as { matchLabels?: { app?: string } } | undefined)?.matchLabels ?? {}));
  for (const role of [...MODEL_ROLES, 'orchestrator']) assert.ok(!selected.includes(JSON.stringify({ app: role })), role);
});

// The local binding builds its processes from the same agentSpecs, with local addresses.
const model = 'opencode-go/deepseek-v4.1-flash:high';
const config: FactoryConfig = {
  name: 'f',
  image: 'img',
  providerKeys: { 'opencode-go': 'OPENCODE_API_KEY' },
  sandbox: {},
  roles: { orchestrator: { model }, planner: { model }, coder: { model }, reviewer: { model }, judge: { model }, designer: { model } },
};
const local = agentSpecs(config, { agentUrl: (role, index) => `https://127.0.0.1:${role}${index}`, codeRepo: '', scenariosRepo: '', sandboxAddressPattern: '' });
const localEnv = (role: string) => local.find((spec) => spec.role === role)?.env ?? [];

test('the local binding gives each model role the orchestrator address', () => {
  for (const role of MODEL_ROLES) assert.deepEqual(localEnv(role).find((entry) => entry.name === 'ORCHESTRATOR_URL'), { name: 'ORCHESTRATOR_URL', value: 'https://127.0.0.1:orchestrator0' }, role);
});

test('the local binding gives the orchestrator every model role as a caller', () => {
  assert.deepEqual(localEnv('orchestrator').find((entry) => entry.name === 'CALLERS'), { name: 'CALLERS', value: 'operator,planner,coder,judge,reviewer,designer' });
});

test('without a designer, the designer is not a caller', () => {
  const { designer, ...roles } = config.roles;
  const specs = agentSpecs({ ...config, roles }, { agentUrl: () => '', codeRepo: '', scenariosRepo: '', sandboxAddressPattern: '' });
  const callers = specs.find((spec) => spec.role === 'orchestrator')?.env.find((entry) => entry.name === 'CALLERS');
  assert.deepEqual(callers, { name: 'CALLERS', value: 'operator,planner,coder,judge,reviewer' });
});

test('architecture.svg shows the quota calls from the model roles to the orchestrator', () => {
  const svg = readFileSync(new URL('../../architecture.svg', import.meta.url), 'utf8');
  assert.match(svg, /GET \/quota\/wait/);
  assert.match(svg, /POST \/quota\/spend/);
});
