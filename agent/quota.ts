import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { BadRequest, DATA_DIR, HTTP_OK, readJson, reply, requireCaller } from './service.ts';

export type QuotaLimit = { usd?: number; tokens?: number; windowHours?: number };
// `usd` limits the whole factory over `windowHours`; each provider has its own limits, over its own window when it sets one.
export type QuotaConfig = { windowHours?: number; usd?: number; providers?: Record<string, QuotaLimit> };

const DEFAULT_WINDOW_HOURS = 5;
const MS_PER_HOUR = 3_600_000;
const HTTP_NO_CONTENT = 204;
const MAX_SPEND_BODY_BYTES = 4096;
const MAX_PROVIDER_CHARS = 200;
const AGENT = /^[a-z][a-z0-9-]*-\d+$/;
const TOP_KEYS = ['windowHours', 'usd', 'providers'];
const PROVIDER_KEYS = ['usd', 'tokens', 'windowHours'];

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

function positive(value: unknown, key: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) throw new Error(`${key}: ${JSON.stringify(value)} is not a positive number`);
  return value;
}

// The quota block of a factory file; undefined when there is none. With `providerKeys`, a provider outside it is refused.
// Every refusal names the offending key.
export function parseQuota(raw: unknown, providerKeys?: Record<string, string>): QuotaConfig | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (!isObject(raw)) throw new Error('quota: expected a mapping');
  for (const key of Object.keys(raw)) if (!TOP_KEYS.includes(key)) throw new Error(`quota.${key}: unknown key`);
  const quota: QuotaConfig = {};
  if (raw.windowHours !== undefined) quota.windowHours = positive(raw.windowHours, 'quota.windowHours');
  if (raw.usd !== undefined) quota.usd = positive(raw.usd, 'quota.usd');
  if (raw.providers !== undefined) {
    if (!isObject(raw.providers)) throw new Error('quota.providers: expected a mapping');
    quota.providers = {};
    for (const [id, limit] of Object.entries(raw.providers)) {
      const at = `quota.providers.${id}`;
      if (providerKeys && !Object.hasOwn(providerKeys, id)) throw new Error(`${at}: provider is not in providerKeys`);
      if (!isObject(limit)) throw new Error(`${at}: expected a mapping`);
      for (const key of Object.keys(limit)) if (!PROVIDER_KEYS.includes(key)) throw new Error(`${at}.${key}: unknown key`);
      const parsed: QuotaLimit = {};
      for (const key of PROVIDER_KEYS) if (limit[key] !== undefined) parsed[key as keyof QuotaLimit] = positive(limit[key], `${at}.${key}`);
      quota.providers[id] = parsed;
    }
  }
  return quota;
}

type Entry = { at: number; provider: string; usd: number; tokens: number };
type Limit = { name: string; provider?: string; metric: 'usd' | 'tokens'; max: number; windowMs: number };
type Report = (event: string, fields: object) => void;

const isEntry = (value: unknown): value is Entry => isObject(value) && typeof value.provider === 'string'
  && [value.at, value.usd, value.tokens].every((field) => typeof field === 'number' && Number.isFinite(field) && field >= 0);

// The factory's spend over rolling windows, kept in `path` so a restart keeps it.
export class Quota {
  private entries: Entry[] = [];
  private readonly paused = new Set<string>();
  private readonly config: QuotaConfig | undefined;
  private readonly path: string | undefined;
  private readonly report: Report;
  private readonly now: () => number;

  constructor(config: QuotaConfig | undefined, path: string | undefined, report: Report, now: () => number = Date.now) {
    this.config = config;
    this.path = path;
    this.report = report;
    this.now = now;
    if (!path) return;
    try {
      const saved: unknown = JSON.parse(readFileSync(path, 'utf8'));
      if (Array.isArray(saved)) this.entries = saved.filter(isEntry);
    } catch {
      // No ledger yet, or an unreadable one: start empty.
    }
  }

  spend(provider: string, usd: number, tokens: number): void {
    const now = this.now();
    const keep = this.largestWindowMs();
    this.entries = this.entries.filter((entry) => entry.at + keep > now);
    if (usd > 0 || tokens > 0) this.entries.push({ at: now, provider, usd, tokens });
    this.save();
  }

  // Epoch ms when the provider may call again; undefined when it may call now.
  wait(provider: string): number | undefined {
    const now = this.now();
    let resumeAt: number | undefined;
    let reached = '';
    for (const limit of this.limitsOf(provider)) {
      const at = this.resumeOf(limit, now);
      if (at !== undefined && (resumeAt === undefined || at > resumeAt)) {
        resumeAt = at;
        reached = limit.name;
      }
    }
    if (resumeAt !== undefined && !this.paused.has(provider)) {
      this.paused.add(provider);
      this.report('quota paused', { provider, limit: reached, resumeAt });
    } else if (resumeAt === undefined && this.paused.delete(provider)) {
      this.report('quota resumed', { provider });
    }
    return resumeAt;
  }

  private windowMs(hours?: number): number {
    return (hours ?? this.config?.windowHours ?? DEFAULT_WINDOW_HOURS) * MS_PER_HOUR;
  }

  private largestWindowMs(): number {
    const own = Object.values(this.config?.providers ?? {}).map((limit) => this.windowMs(limit.windowHours));
    return Math.max(this.windowMs(), ...own);
  }

  private limitsOf(provider: string): Limit[] {
    const limits: Limit[] = [];
    if (this.config?.usd !== undefined) limits.push({ name: 'usd', metric: 'usd', max: this.config.usd, windowMs: this.windowMs() });
    const own = this.config?.providers && Object.hasOwn(this.config.providers, provider) ? this.config.providers[provider] : undefined;
    for (const metric of ['usd', 'tokens'] as const) {
      const max = own?.[metric];
      if (max !== undefined) limits.push({ name: `providers.${provider}.${metric}`, provider, metric, max, windowMs: this.windowMs(own?.windowHours) });
    }
    return limits;
  }

  // The moment enough of the oldest entries have left the window for the total to fall below the limit.
  private resumeOf(limit: Limit, now: number): number | undefined {
    const inWindow = this.entries
      .filter((entry) => entry.at + limit.windowMs > now && (limit.provider === undefined || entry.provider === limit.provider))
      .sort((a, b) => a.at - b.at);
    let total = inWindow.reduce((sum, entry) => sum + entry[limit.metric], 0);
    if (total < limit.max) return undefined;
    for (const entry of inWindow) {
      total -= entry[limit.metric];
      if (total < limit.max) return entry.at + limit.windowMs;
    }
    return inWindow[inWindow.length - 1].at + limit.windowMs;
  }

  private save(): void {
    if (!this.path) return;
    try {
      mkdirSync(dirname(this.path), { recursive: true });
      const temporary = `${this.path}.tmp`;
      writeFileSync(temporary, JSON.stringify(this.entries));
      renameSync(temporary, this.path);
    } catch (error) {
      this.report('quota ledger not saved', { error: String(error) });
    }
  }
}

// POST /quota/spend and GET /quota/wait. False when the request is not one of these routes.
export async function quotaRoute(quota: Quota, request: IncomingMessage, response: ServerResponse): Promise<boolean> {
  const url = new URL(request.url ?? '/', 'http://localhost');
  const spend = request.method === 'POST' && url.pathname === '/quota/spend';
  const wait = request.method === 'GET' && url.pathname === '/quota/wait';
  if (!spend && !wait) return false;
  if (requireCaller(request, response, AGENT) === undefined) return true;
  if (wait) {
    const provider = url.searchParams.get('provider');
    if (!provider || provider.length > MAX_PROVIDER_CHARS) throw new BadRequest('provider must be a non-empty string');
    const resumeAt = quota.wait(provider);
    reply(response, HTTP_OK, resumeAt === undefined ? {} : { resumeAt });
    return true;
  }
  const { provider, usd, tokens } = await readJson<{ provider: unknown; usd: unknown; tokens: unknown }>(request, MAX_SPEND_BODY_BYTES);
  if (typeof provider !== 'string' || provider === '' || provider.length > MAX_PROVIDER_CHARS) throw new BadRequest('provider must be a non-empty string');
  for (const [name, amount] of Object.entries({ usd, tokens })) {
    if (typeof amount !== 'number' || !Number.isFinite(amount) || amount < 0) throw new BadRequest(`${name} must be a finite number, zero or more`);
  }
  quota.spend(provider, usd as number, tokens as number);
  response.writeHead(HTTP_NO_CONTENT).end();
  return true;
}

// The routes of an orchestrator whose QUOTA variable holds `env`; the ledger lives in `dataDir`.
export function quotaRoutes(env: string | undefined, report: Report, dataDir: string = DATA_DIR, now: () => number = Date.now): (request: IncomingMessage, response: ServerResponse) => Promise<boolean> {
  const path = env ? join(dataDir, 'quota.json') : undefined;
  const quota = new Quota(env ? parseQuota(JSON.parse(env)) : undefined, path, report, now);
  return (request, response) => quotaRoute(quota, request, response);
}
