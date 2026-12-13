// Usage: node deploy/local.ts <setup|up|down|destroy|status> [factory.yaml]
//        node deploy/local.ts run <factory.yaml> <project>
// Runs a factory on this machine: one process per agent on loopback, bare git repositories, sandboxes in Docker.
import { type ChildProcess, execFileSync, spawn, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { appendFileSync, chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createServer, connect } from 'node:net';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { parseEnv } from 'node:util';
import { parse } from 'yaml';
import { LOCAL_PORTS_ENV } from '../agent/service.ts';
import { destroyFactory } from './destroy.ts';
import { CODE_HOOK, installHook, SCENARIOS_HOOK } from './hooks.ts';
import { loadExtension, mergeSandbox, promptsWith } from './extensions.ts';
import { withProjectSandbox } from './project-sandbox.ts';
import { clearConversationStores, resetAgentState } from './reset.ts';
import { type AgentSpec, agentSpecs, type Env, type FactoryConfig, LAUNCHER_CALLER, providersEnv, SANDBOX_OBSERVER } from './roles.ts';
import type { Totals } from '../bench/usage.ts';

type State = { token: string; ports: Record<string, number>; pids: Record<string, number> };
type Process = { pod: string; script: string; env: Record<string, string> };

const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url));
const LOOPBACK = '::1';
const TOKEN_BYTES = 32;
// An exported patch can exceed execFileSync's 1 MB default.
const GIT_MAX_OUTPUT_BYTES = 256 * 1024 * 1024;
const START_DEADLINE_MS = 60_000;
const STOP_DEADLINE_MS = 10_000;
const POLL_MS = 500;
const EXECUTABLE = 0o755;
const PRIVATE = 0o600;
const GIT_IDENTITY = ['-c', 'user.name=factory', '-c', 'user.email=factory@factory.invalid', '-c', 'commit.gpgsign=false'];
const USAGE = 'usage: node deploy/local.ts <setup|up|down|destroy|status> [factory.yaml] | run <factory.yaml> <project>';
const DATA_IGNORE = '.factory/';

const [command, configFile = 'factory.yaml', project] = process.argv.slice(2);
if (!command) throw new Error(USAGE);
if (command === 'setup') setup(configFile);
const config = parse(readFileSync(configFile, 'utf8')) as FactoryConfig;
const configDir = dirname(realpathSync(configFile));
const extensions = (config.extensions ?? []).map((dir) => loadExtension(resolve(configDir, dir)));
const home = join(configDir, '.factory', config.name);
const statePath = join(home, 'state.json');

if (command === 'up') await up();
else if (command === 'down') await down();
else if (command === 'destroy') process.exitCode = await destroyFactory({ name: config.name, home, down, docker: dockerCommand });
else if (command === 'status') status();
else if (command === 'run' && project) process.exitCode = await run(project);
else if (command !== 'setup') throw new Error(USAGE);

// Writes a factory file from factories/example.yaml, named after the repository holding it, and git-ignores its data.
function setup(file: string): void {
  if (existsSync(file)) throw new Error(`${file} already exists`);
  const dir = dirname(resolve(file));
  mkdirSync(dir, { recursive: true });
  const toplevel = spawnSync('git', ['-C', dir, 'rev-parse', '--show-toplevel'], { encoding: 'utf8' });
  const root = toplevel.status === 0 ? toplevel.stdout.trim() : dir;
  const name = basename(root).toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '');
  const example = readFileSync(join(REPO_ROOT, 'factories', 'example.yaml'), 'utf8');
  writeFileSync(file, example.replace(/^name: \S+/m, `name: ${name}`));
  const gitignore = join(root, '.gitignore');
  const ignored = existsSync(gitignore) ? readFileSync(gitignore, 'utf8') : '';
  const separator = ignored && !ignored.endsWith('\n') ? '\n' : '';
  if (!ignored.split('\n').includes(DATA_IGNORE)) appendFileSync(gitignore, `${separator}${DATA_IGNORE}\n`);
  console.log(`${file} written for factory ${name}; ${DATA_IGNORE} ignored in ${gitignore}. Set its roles and providerKeys, then run up.`);
}

type Log = (...args: unknown[]) => void;

// `orchestratorEnv` is added to the orchestrator's environment only.
async function up(log: Log = console.log, orchestratorEnv: Record<string, string> = {}): Promise<void> {
  const state = loadState();
  const running = Object.keys(state.pids).filter((pod) => alive(state.pids[pod]));
  if (running.length) throw new Error(`${config.name} is already running (${running.join(', ')}); run down first`);
  mkdirSync(join(home, 'logs'), { recursive: true });
  initRepository(join(home, 'code.git'), CODE_HOOK);
  initRepository(join(home, 'scenarios.git'), SCENARIOS_HOOK);
  writePrompts();
  writeExtensionTools();
  for (const pod of podNames()) state.ports[pod] ??= await freePort();
  const processes = [...agentProcesses(state, orchestratorEnv), launcherProcess(state)];
  for (const { pod, script, env } of processes) state.pids[pod] = start(pod, script, env).pid ?? 0;
  saveState(state);
  const late = await notListening(state, Date.now() + START_DEADLINE_MS);
  status(log);
  if (late.length) throw new Error(`not listening after ${START_DEADLINE_MS} ms: ${late.join(', ')}; see their logs`);
}

async function down(log: Log = console.log): Promise<void> {
  const state = loadState();
  for (const pid of Object.values(state.pids)) if (alive(pid)) process.kill(pid, 'SIGTERM');
  const deadline = Date.now() + STOP_DEADLINE_MS;
  while (Object.values(state.pids).some(alive) && Date.now() < deadline) await sleep(POLL_MS);
  for (const pid of Object.values(state.pids)) if (alive(pid)) process.kill(pid, 'SIGKILL');
  // The launcher removes its sandboxes on SIGTERM; these are what a killed launcher left.
  const containers = execFileSync('docker', ['ps', '--all', '--quiet', '--filter', `label=factory.local=${config.name}`], { encoding: 'utf8' }).split(/\s+/).filter(Boolean);
  if (containers.length) execFileSync('docker', ['rm', '--force', ...containers], { stdio: 'ignore' });
  saveState({ ...state, pids: {} });
  log(`${config.name} stopped; its repositories and agent data stay in ${home}`);
}

function dockerCommand(args: string[]): Promise<{ code: number; output: string }> {
  const result = spawnSync('docker', args, { encoding: 'utf8' });
  return Promise.resolve({ code: result.status ?? 1, output: `${result.stdout}${result.stderr}${result.error ?? ''}` });
}

function status(log: Log = console.log): void {
  const state = loadState();
  for (const pod of podNames()) {
    const pid = state.pids[pod];
    const condition = pid && alive(pid) ? `running, pid ${pid}` : 'stopped';
    log(`${pod.padEnd(14)} ${condition.padEnd(20)} ${urlOf(state, pod)}  ${logOf(pod)}`);
  }
}

// A project holds spec.md, scenarios/<set>/*.json and optionally seed/ and prepare.sh, as for bench/project.sh,
// or a base file naming a repository and commit to start from; instance_id makes the patch a SWE-bench prediction.
async function run(name: string): Promise<number> {
  const projectDir = [join(REPO_ROOT, 'projects', name), resolve(name)].find((dir) => existsSync(join(dir, 'spec.md')));
  if (!projectDir) throw new Error(`no project with a spec.md at ${name}`);
  return withProjectSandbox(join(projectDir, 'sandbox.json'), join(home, 'project-sandbox.json'), () => runProject(projectDir));
}

async function runProject(projectDir: string): Promise<number> {
  const state = loadState();
  if (!alive(state.pids['orchestrator-0'] ?? 0)) throw new Error(`${config.name} is not running; run up first`);
  const template = readFileSync(join(projectDir, 'spec.md'), 'utf8');
  // Specs with {{RUN}} take fresh feature names per run, so no branch or scenario set is reused.
  const runId = template.includes('{{RUN}}') ? String(Date.now()).slice(-6) : '';
  // A stopped factory has no open store; restarting makes every agent begin without an earlier conversation.
  await down(console.error);
  await clearConversationStores(home);
  // No person waits during a run, so the orchestrator stops at once on an unsure verdict.
  await up(console.error, { HUMAN_TIMEOUT_SECONDS: '0' });
  resetAgentState(join(home, 'agents'));
  seedCode(projectDir);
  if (existsSync(join(projectDir, 'scenarios'))) pushScenarios(join(projectDir, 'scenarios'), runId ? `-${runId}` : '');
  const offsets = Object.fromEntries(podNames().map((pod) => [pod, existsSync(logOf(pod)) ? statSync(logOf(pod)).size : 0]));
  const operator = spawn(process.execPath, [join(REPO_ROOT, 'bench/orchestrator.ts')], {
    cwd: REPO_ROOT,
    stdio: ['pipe', 'pipe', 'inherit'],
    env: { ...baseEnv(), POD_NAME: 'operator-0', FACTORY_TOKEN: state.token, ORCHESTRATOR_URL: urlOf(state, 'orchestrator-0'), PLANNER_URL: urlOf(state, 'planner-0') },
  });
  operator.stdin.end(template.replaceAll('{{RUN}}', runId));
  let output = '';
  operator.stdout.on('data', (chunk) => { output += chunk; });
  const code = await exitCode(operator);
  if (code !== 0) process.stdout.write(output);
  else console.log(JSON.stringify({ ...JSON.parse(output), usage: spentSince(offsets), patch: exportPatch(projectDir) }));
  return code;
}

// Every pod logs its model calls, so the logs hold the whole run's spend.
function spentSince(offsets: Record<string, number>): Totals {
  const totals: Totals = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 };
  for (const [pod, offset] of Object.entries(offsets)) {
    if (!existsSync(logOf(pod))) continue;
    const lines = readFileSync(logOf(pod)).subarray(offset).toString('utf8').split('\n');
    for (const line of lines.filter((entry) => entry.includes('"component":"llm"'))) {
      const call = JSON.parse(line) as Totals;
      for (const field of Object.keys(totals) as (keyof Totals)[]) totals[field] += call[field];
    }
  }
  return totals;
}

function agentProcesses(state: State, orchestratorEnv: Record<string, string> = {}): Process[] {
  const envFile = join(REPO_ROOT, '.env');
  const keys = { ...process.env, ...(existsSync(envFile) ? parseEnv(readFileSync(envFile, 'utf8')) : {}) };
  const specs = agentSpecs(config, addresses(state));
  return specs.flatMap((spec) => podsOf(spec).map((pod) => {
    const own = { ...common(state, pod), ...resolved([...providersEnv(config), ...spec.env], keys) };
    const addressed = spec.port === 'a2a' ? { ...own, AGENT_URL: urlOf(state, pod) } : own;
    const env = pod.startsWith('orchestrator-') ? { ...addressed, ...orchestratorEnv } : addressed;
    return { pod, script: spec.script ?? 'agent/agent.ts', env };
  }));
}

function launcherProcess(state: State): Process {
  const sandbox = mergeSandbox(config.sandbox, extensions);
  const env: Record<string, string> = {
    ...common(state, 'launcher-0'),
    FACTORY_NAME: config.name,
    ORCHESTRATOR: LAUNCHER_CALLER,
    OBSERVERS: SANDBOX_OBSERVER,
    CODE_REPO_DIR: join(home, 'code.git'),
    TTL_SECONDS: String(sandbox.ttlSeconds),
    FETCH_IMAGE: sandbox.fetchImage,
    BUILD_IMAGE: sandbox.buildImage,
    BUILD_COMMAND: sandbox.buildCommand,
    RUN_COMMAND: sandbox.runCommand,
    SANDBOX_ENV: JSON.stringify(sandbox.env ?? {}),
  };
  if (sandbox.runImage) env.RUN_IMAGE = sandbox.runImage;
  if (sandbox.browserImage) env.BROWSER_IMAGE = sandbox.browserImage;
  if (sandbox.buildDeadlineSeconds) env.BUILD_DEADLINE_SECONDS = String(sandbox.buildDeadlineSeconds);
  if (sandbox.resources) env.SANDBOX_RESOURCES = JSON.stringify(sandbox.resources);
  return { pod: 'launcher-0', script: 'launcher/docker.ts', env };
}

function addresses(state: State) {
  return {
    agentUrl: (role: string, index: number) => urlOf(state, `${role}-${index}`),
    codeRepo: `file://${join(home, 'code.git')}`,
    scenariosRepo: `file://${join(home, 'scenarios.git')}`,
    sandboxAddressPattern: '^127\\.0\\.0\\.1:\\d+$',
  };
}

function common(state: State, pod: string): Record<string, string> {
  return {
    ...baseEnv(),
    POD_NAME: pod,
    NAMESPACE: config.name,
    DATA_DIR: join(home, 'agents', pod),
    PROMPT_DIR: join(home, 'prompts'),
    // Agent data sits inside this repository; without the ceiling, git in an agent's directory would act on it.
    GIT_CEILING_DIRECTORIES: join(home, 'agents'),
    // The user's git config may sign commits or run hooks an agent cannot satisfy, which fails every agent commit.
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_NOSYSTEM: '1',
    EXTENSIONS_DIR: join(home, 'extensions'),
    FACTORY_TOKEN: state.token,
    LISTEN_PORT: String(state.ports[pod]),
    [LOCAL_PORTS_ENV]: JSON.stringify(state.ports),
  };
}

// Agents get no other variable of this shell, so nothing outside the factory file reaches them.
function baseEnv(): Record<string, string> {
  const { PATH = '', HOME = '', TMPDIR = tmpdir() } = process.env;
  return { PATH, HOME, TMPDIR };
}

function resolved(env: Env[], keys: Record<string, string | undefined>): Record<string, string> {
  return Object.fromEntries(env.map((entry) => {
    if (!entry.secret) return [entry.name, entry.value];
    const key = keys[entry.name];
    if (!key) throw new Error(`neither .env nor the shell sets ${entry.name}`);
    return [entry.name, key];
  }));
}

function start(pod: string, script: string, env: Record<string, string>): ChildProcess {
  mkdirSync(env.DATA_DIR, { recursive: true });
  const log = openSync(logOf(pod), 'a');
  const child = spawn(process.execPath, [join(REPO_ROOT, script)], { cwd: REPO_ROOT, env, detached: true, stdio: ['ignore', log, log] });
  child.unref();
  return child;
}

async function notListening(state: State, deadline: number): Promise<string[]> {
  let waiting = podNames();
  while (waiting.length && Date.now() < deadline) {
    const answered = await Promise.all(waiting.map((pod) => accepts(state.ports[pod])));
    waiting = waiting.filter((_, index) => !answered[index] && alive(state.pids[waiting[index]]));
    if (waiting.length) await sleep(POLL_MS);
  }
  return [...waiting, ...podNames().filter((pod) => !alive(state.pids[pod]))];
}

function accepts(port: number): Promise<boolean> {
  const { promise, resolve: settle } = Promise.withResolvers<boolean>();
  const socket = connect(port, LOOPBACK, () => {
    settle(true);
    socket.destroy();
  });
  socket.once('error', () => settle(false));
  return promise;
}

function freePort(): Promise<number> {
  const { promise, resolve: settle, reject } = Promise.withResolvers<number>();
  const server = createServer();
  server.once('error', reject);
  server.listen(0, LOOPBACK, () => {
    const { port } = server.address() as { port: number };
    server.close(() => settle(port));
  });
  return promise;
}

function initRepository(dir: string, hook: string): void {
  if (!existsSync(dir)) {
    git(REPO_ROOT, ['init', '--quiet', '--bare', '--initial-branch=main', dir]);
    const emptyTree = git(dir, ['mktree'], '');
    git(dir, ['update-ref', 'refs/heads/main', git(dir, ['commit-tree', emptyTree, '-m', 'chore: start'])]);
  }
  installHook(dir, hook);
}

function writePrompts(): void {
  const promptDir = join(REPO_ROOT, 'agent', 'prompts');
  const base = Object.fromEntries(readdirSync(promptDir).filter((file) => file.endsWith('.md')).map((file) => [file, readFileSync(join(promptDir, file), 'utf8')]));
  mkdirSync(join(home, 'prompts'), { recursive: true });
  for (const [file, text] of Object.entries(promptsWith(base, extensions))) writeFileSync(join(home, 'prompts', file), text);
}

// Under the repository, so a tool module resolves its node_modules.
function writeExtensionTools(): void {
  rmSync(join(home, 'extensions'), { recursive: true, force: true });
  for (const { name, tools } of extensions) {
    if (!Object.keys(tools).length) continue;
    mkdirSync(join(home, 'extensions', name), { recursive: true });
    for (const [file, text] of Object.entries(tools)) writeFileSync(join(home, 'extensions', name, file), text);
  }
}

// main becomes the base commit, the seed, or an empty commit; integration, agent branches and candidates from an earlier project go.
function seedCode(projectDir: string): void {
  const base = join(projectDir, 'base');
  if (existsSync(base)) seedFromRepository(projectDir, readFileSync(base, 'utf8').trim().split(/\s+/));
  else seedFromDirectory(projectDir);
  const bare = join(home, 'code.git');
  const stale = git(bare, ['for-each-ref', '--format=delete %(refname)', 'refs/heads/integration', 'refs/heads/agents', 'refs/candidates']);
  if (stale) git(bare, ['update-ref', '--stdin'], `${stale}\n`);
}

// The commit keeps its history, so coders and the reviewer see the repository as it was.
function seedFromRepository(projectDir: string, [repository, commit]: string[]): void {
  if (!repository || !commit) throw new Error(`${join(projectDir, 'base')} must hold "<repository> <commit>"`);
  const source = existsSync(resolve(projectDir, repository)) ? resolve(projectDir, repository) : repository;
  const work = mkdtempSync(join(tmpdir(), 'factory-seed-'));
  try {
    git(REPO_ROOT, ['clone', '--quiet', '--bare', source, work]);
    git(work, ['push', '--quiet', '--force', join(home, 'code.git'), `${commit}:refs/heads/main`]);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

function seedFromDirectory(projectDir: string): void {
  const work = mkdtempSync(join(tmpdir(), 'factory-seed-'));
  try {
    const seed = join(projectDir, 'seed');
    if (existsSync(seed)) cpSync(seed, work, { recursive: true });
    const prepare = join(projectDir, 'prepare.sh');
    if (existsSync(prepare)) execFileSync(prepare, [work], { stdio: 'inherit' });
    git(work, ['init', '--quiet', '--initial-branch=main']);
    git(work, ['add', '--all']);
    git(work, ['commit', '--quiet', '--allow-empty', '-m', `chore: seed ${basename(projectDir)}`]);
    git(work, ['push', '--quiet', '--force', join(home, 'code.git'), 'main:main']);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

// What the run integrated, as a patch against main; empty when nothing was integrated.
function exportPatch(projectDir: string): string {
  const bare = join(home, 'code.git');
  const integrated = git(bare, ['for-each-ref', 'refs/heads/integration']) !== '';
  // git() trims, which drops a trailing blank context line and corrupts the patch.
  const diff = integrated ? execFileSync('git', ['diff', '--binary', 'main', 'integration'], { cwd: bare, encoding: 'utf8', maxBuffer: GIT_MAX_OUTPUT_BYTES }) : '';
  const runDir = join(home, 'runs', String(Date.now()));
  mkdirSync(runDir, { recursive: true });
  const patch = join(runDir, 'patch.diff');
  writeFileSync(patch, diff);
  const instanceFile = join(projectDir, 'instance_id');
  if (existsSync(instanceFile)) {
    const prediction = { instance_id: readFileSync(instanceFile, 'utf8').trim(), model_name_or_path: config.name, model_patch: diff };
    writeFileSync(join(runDir, 'prediction.jsonl'), `${JSON.stringify(prediction)}\n`);
  }
  return patch;
}

function pushScenarios(scenariosDir: string, suffix: string): void {
  const work = mkdtempSync(join(tmpdir(), 'factory-scenarios-'));
  try {
    git(REPO_ROOT, ['clone', '--quiet', join(home, 'scenarios.git'), work]);
    for (const set of readdirSync(scenariosDir)) {
      const target = join(work, `${set}${suffix}`);
      mkdirSync(target, { recursive: true });
      for (const file of readdirSync(join(scenariosDir, set)).filter((name) => name.endsWith('.json'))) cpSync(join(scenariosDir, set, file), join(target, file));
    }
    git(work, ['add', '--all']);
    if (!git(work, ['status', '--porcelain'])) return;
    git(work, ['commit', '--quiet', '-m', `test: add scenarios${suffix}`]);
    git(work, ['push', '--quiet', 'origin', 'main']);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

// Without POD_NAME, the repositories' hooks treat the push as the operator's.
function git(cwd: string, args: string[], input?: string): string {
  const { POD_NAME: _agent, ...env } = process.env;
  return execFileSync('git', [...GIT_IDENTITY, ...args], { cwd, env, input, encoding: 'utf8', maxBuffer: GIT_MAX_OUTPUT_BYTES }).trim();
}

function podNames(): string[] {
  const roles = agentSpecs(config, { agentUrl: () => '', codeRepo: '', scenariosRepo: '', sandboxAddressPattern: '' });
  return [...roles.flatMap(podsOf), 'launcher-0'];
}

function podsOf(spec: AgentSpec): string[] {
  return Array.from({ length: spec.replicas ?? 1 }, (_, index) => `${spec.role}-${index}`);
}

// pi-a2a allows plain HTTP only to a loopback name, so every local agent is localhost on its own port.
function urlOf(state: State, pod: string): string {
  return `http://localhost:${state.ports[pod]}`;
}

function logOf(pod: string): string {
  return join(home, 'logs', `${pod}.log`);
}

function alive(pid: number): boolean {
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function exitCode(child: ChildProcess): Promise<number> {
  const { promise, resolve: settle } = Promise.withResolvers<number>();
  child.once('close', (code) => settle(code ?? 1));
  return promise;
}

function loadState(): State {
  if (existsSync(statePath)) return JSON.parse(readFileSync(statePath, 'utf8')) as State;
  return { token: randomBytes(TOKEN_BYTES).toString('hex'), ports: {}, pids: {} };
}

function saveState(state: State): void {
  mkdirSync(home, { recursive: true });
  writeFileSync(statePath, JSON.stringify(state, null, 2), { mode: PRIVATE });
}
