import { mkdir, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { parsePlan, planDesign, planSkeleton } from './plan.ts';

// Where a run's plan lives: the briefs and skeleton in memory, keyed by run, and the plan file of a run.
export type PlanStore = { briefs: Map<string, Map<string, string>>; skeletons: Map<string, string>; designs?: Map<string, string>; file: (run: string) => string };

// Saves a run's plan to memory and to its plan file.
export async function storePlan(store: PlanStore, run: string, text: string): Promise<void> {
  store.briefs.set(run, parsePlan(text));
  const skeleton = planSkeleton(text);
  if (skeleton !== undefined) store.skeletons.set(run, skeleton);
  const design = planDesign(text);
  if (design !== undefined) store.designs?.set(run, design);
  await mkdir(dirname(store.file(run)), { recursive: true });
  await writeFile(store.file(run), text);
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

// The review types named on the brief's `Reviews:` line: known names only, no duplicates; `["code"]` when none.
export function parseReviews(brief: string): string[] {
  const names = (lineValue(brief, 'Reviews') ?? '').split(',').map((name) => name.trim().toLowerCase()).filter((name) => (REVIEW_NAMES as readonly string[]).includes(name));
  const unique = [...new Set(names)];
  return unique.length ? unique : ['code'];
}

// The paths on the brief's `Pages:` line: entries starting with `/`, no duplicates, at most 5; `["/"]` when none.
export function parsePages(brief: string): string[] {
  const paths = (lineValue(brief, 'Pages') ?? '').split(',').map((path) => path.trim()).filter((path) => path.startsWith('/'));
  const unique = [...new Set(paths)].slice(0, 5);
  return unique.length ? unique : ['/'];
}

// The stored brief for a feature, or the error text naming the feature and the ones the plan does name.
// A line `Shared skeleton: yes` in the brief is replaced by the plan's skeleton; a plan without one refuses the brief.
// A line `Design system: yes` is replaced the same way by the plan's design system.
export function briefFor(briefs: Map<string, string> | undefined, feature: string, skeleton?: string, design?: string): { brief: string } | { error: string } {
  const brief = briefs?.get(feature);
  if (brief !== undefined) {
    const lines = brief.split('\n');
    const skeletonAt = lines.findIndex((line) => isLine(line, 'Shared skeleton: yes'));
    const designAt = usesDesign(brief) ? lines.findIndex(isDesignLine) : -1;
    if (skeletonAt >= 0 && skeleton === undefined) return { error: `The brief of ${feature} relies on the shared skeleton, but the plan has no Shared skeleton section; nothing was delivered.` };
    if (designAt >= 0 && design === undefined) return { error: `The brief of ${feature} relies on the design system, but the plan has no Design system section; nothing was delivered.` };
    if (skeletonAt >= 0) lines[skeletonAt] = skeleton as string;
    if (designAt >= 0) lines[designAt] = design as string;
    return { brief: lines.join('\n') };
  }
  const known = briefs && briefs.size ? [...briefs.keys()].join(', ') : 'none (no plan was stored; call deliver_plan first)';
  return { error: `The plan does not name the feature ${feature}; nothing was delivered. Features in the plan: ${known}` };
}
