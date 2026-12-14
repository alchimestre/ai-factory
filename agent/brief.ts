import { mkdir, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { parsePlan, planDesign } from './plan.ts';
import type { SkeletonFile } from './skeleton.ts';

// Where a run's plan lives: the briefs and skeleton files in memory, keyed by run, and the plan file of a run.
export type PlanStore = { briefs: Map<string, Map<string, string>>; skeletons: Map<string, SkeletonFile[]>; designs?: Map<string, string>; file: (run: string) => string };

// Beside the plan file, so a restarted process can still tell its briefs which shared files exist.
export const skeletonFile = (store: Pick<PlanStore, 'file'>, run: string) => `${store.file(run)}.skeleton.json`;

// Saves a run's plan, with the skeleton files published for it, to memory and to its plan file.
export async function storePlan(store: PlanStore, run: string, text: string, skeleton: SkeletonFile[] = []): Promise<void> {
  store.briefs.set(run, parsePlan(text));
  if (skeleton.length) store.skeletons.set(run, skeleton);
  const design = planDesign(text);
  if (design !== undefined) store.designs?.set(run, design);
  await mkdir(dirname(store.file(run)), { recursive: true });
  await writeFile(store.file(run), text);
  if (skeleton.length) await writeFile(skeletonFile(store, run), JSON.stringify(skeleton));
}

export const REVIEW_NAMES = ['code', 'ux', 'ui', 'safety'] as const;

const isLine = (line: string, text: string) => line.trim().replace(/^- /, '').trim() === text;
const isDesignLine = (line: string) => isLine(line, 'Design system: yes');

// Whether the brief has a `Design system: yes` line, optionally as a list item.
export function usesDesign(brief: string): boolean {
  return brief.split('\n').some(isDesignLine);
}

function lineValue(brief: string, key: string): string | undefined {
  let found: string | undefined;
  for (const line of brief.split('\n')) {
    const match = /^\s*(?:[-*]\s+)?(?:\*\*)?(\w+):(?:\*\*)?\s*(.*)$/.exec(line);
    if (match && match[1].toLowerCase() === key.toLowerCase()) found = match[2];
  }
  return found;
}

// The review types named on the brief's `Reviews:` line, as written (`write_brief` guarantees them); `["code"]` when none.
export function parseReviews(brief: string): string[] {
  const names = (lineValue(brief, 'Reviews') ?? '').split(',').map((name) => name.trim().toLowerCase()).filter((name) => name !== '');
  return names.length ? names : ['code'];
}

// The paths on the brief's `Pages:` line, as written (`write_brief` guarantees them); `["/"]` when none.
export function parsePages(brief: string): string[] {
  const paths = (lineValue(brief, 'Pages') ?? '').split(',').map((path) => path.trim()).filter((path) => path !== '');
  return paths.length ? paths : ['/'];
}

export const SCOPES = ['XS', 'S', 'M', 'L'] as const;
const FEATURE_NAME = /^[a-z0-9-]+$/;
const MAX_ACCEPTANCE = 5;
const MAX_PAGES = 5;
const FACTORY_PORT = '8080';

const isText = (value: unknown): value is string => typeof value === 'string' && value.trim() !== '';
const isTexts = (value: unknown): value is string[] => Array.isArray(value) && value.every(isText);

// The brief text for the fields, or the error naming what to fix. Whatever the tool schema cannot express is checked here.
export function renderBrief(args: unknown): { brief: string } | { error: string } {
  const fields = (args ?? {}) as Record<string, unknown>;
  for (const name of ['objective', 'interface', 'boundaries']) if (!isText(fields[name])) return { error: `${name} must be a non-empty string` };
  if (!isText(fields.feature) || !FEATURE_NAME.test(fields.feature)) return { error: `feature must match ${FEATURE_NAME.source}` };
  if (!isTexts(fields.acceptance) || fields.acceptance.length < 1 || fields.acceptance.length > MAX_ACCEPTANCE) {
    return { error: `acceptance must hold 1 to ${MAX_ACCEPTANCE} non-empty criteria: merge or drop criteria, or list the feature as too large` };
  }
  for (const name of ['projectFacts', 'dependsOn']) if (!isTexts(fields[name])) return { error: `${name} must be a list of non-empty strings` };
  if ((fields.dependsOn as string[]).some((name) => !FEATURE_NAME.test(name))) return { error: `dependsOn names must match ${FEATURE_NAME.source}` };
  if (!(SCOPES as readonly unknown[]).includes(fields.scope)) return { error: `scope must be one of ${SCOPES.join(', ')}` };
  const reviews = fields.reviews;
  const known: readonly unknown[] = REVIEW_NAMES;
  if (!Array.isArray(reviews) || reviews.length < 1 || reviews.some((type) => !known.includes(type))) return { error: `reviews must be a non-empty list of: ${REVIEW_NAMES.join(', ')}` };
  if (new Set(reviews).size !== reviews.length) return { error: 'reviews must not repeat a type: list each type once' };
  const pages = fields.pages;
  if (pages !== undefined && (!isTexts(pages) || pages.length > MAX_PAGES || pages.some((page) => !page.startsWith('/')))) {
    return { error: `pages must hold at most ${MAX_PAGES} paths, each starting with /` };
  }
  const lines = [
    `**Objective:** ${fields.objective}`,
    `**Interface:** ${fields.interface}`,
    '**Acceptance criteria:**',
    ...(fields.acceptance as string[]).map((item) => `- ${item}`),
    `**Boundaries:** ${fields.boundaries}`,
    '**Project facts:**',
    ...(fields.projectFacts as string[]).map((fact) => `- ${fact}`),
    ...(fields.sharedSkeleton === true ? ['Shared skeleton: yes'] : []),
    ...(fields.designSystem === true ? ['Design system: yes'] : []),
    `Depends on: ${(fields.dependsOn as string[]).join(', ') || 'none'}`,
    `Scope: ${fields.scope}`,
    ...(Array.isArray(pages) && pages.length ? [`Pages: ${pages.join(', ')}`] : []),
    `Reviews: ${reviews.join(', ')}`,
  ];
  const brief = lines.join('\n');
  for (const match of brief.matchAll(/\bport (\d+)|:(\d+)\/|PORT=(\d+)/gi)) {
    if ((match[1] ?? match[2] ?? match[3]) !== FACTORY_PORT) return { error: `The brief names "${match[0]}", but apps listen on port ${FACTORY_PORT} only: remove it or use ${FACTORY_PORT}.` };
  }
  return { brief };
}

// The stored brief for a feature, or the error text naming the feature and the ones the plan does name.
// A line `Shared skeleton: yes` in the brief is replaced by a sentence naming the skeleton paths; a plan without a skeleton refuses the brief.
// A line `Design system: yes` is replaced the same way by the plan's design system.
export function briefFor(briefs: Map<string, string> | undefined, feature: string, skeleton?: SkeletonFile[], design?: string): { brief: string } | { error: string } {
  const brief = briefs?.get(feature);
  if (brief !== undefined) {
    const lines = brief.split('\n');
    const skeletonAt = lines.findIndex((line) => isLine(line, 'Shared skeleton: yes'));
    const designAt = usesDesign(brief) ? lines.findIndex(isDesignLine) : -1;
    if (skeletonAt >= 0 && !skeleton?.length) return { error: `The brief of ${feature} relies on the shared skeleton, but the plan published no skeleton files; nothing was delivered.` };
    if (designAt >= 0 && design === undefined) return { error: `The brief of ${feature} relies on the design system, but the plan has no Design system section; nothing was delivered.` };
    if (skeletonAt >= 0) lines[skeletonAt] = `The shared files ${(skeleton as SkeletonFile[]).map(({ path }) => path).join(', ')} exist on integration; never edit them.`;
    if (designAt >= 0) lines[designAt] = design as string;
    return { brief: lines.join('\n') };
  }
  const known = briefs && briefs.size ? [...briefs.keys()].join(', ') : 'none (no plan was stored; call deliver_plan first)';
  return { error: `The plan does not name the feature ${feature}; nothing was delivered. Features in the plan: ${known}` };
}
