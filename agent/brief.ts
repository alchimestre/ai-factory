import { mkdir, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { completeSections, parsePlan, planSkeleton } from './plan.ts';

// Where a run's plan lives: the briefs and skeleton in memory, keyed by run, and the plan file of a run.
export type PlanStore = { briefs: Map<string, Map<string, string>>; skeletons: Map<string, string>; file: (run: string) => string };

// Saves a run's plan to memory and to its plan file. A plan whose reply did not `ended` keeps only its complete sections.
export async function storePlan(store: PlanStore, run: string, plan: string, ended = true): Promise<void> {
  const text = ended ? plan : completeSections(plan, false).map(([name, body]) => `## ${name}\n${body}`).join('\n\n');
  store.briefs.set(run, parsePlan(text));
  const skeleton = planSkeleton(text);
  if (skeleton !== undefined) store.skeletons.set(run, skeleton);
  await mkdir(dirname(store.file(run)), { recursive: true });
  await writeFile(store.file(run), text);
}

// The stored brief for a feature, or the error text naming the feature and the ones the plan does name.
// A line `Shared skeleton: yes` in the brief is replaced by the plan's skeleton; a plan without one refuses the brief.
export function briefFor(briefs: Map<string, string> | undefined, feature: string, skeleton?: string): { brief: string } | { error: string } {
  const brief = briefs?.get(feature);
  if (brief !== undefined) {
    const lines = brief.split('\n');
    const at = lines.findIndex((line) => line.trim().replace(/^- /, '').trim() === 'Shared skeleton: yes');
    if (at < 0) return { brief };
    if (skeleton === undefined) return { error: `The brief of ${feature} relies on the shared skeleton, but the plan has no Shared skeleton section; nothing was delivered.` };
    lines[at] = skeleton;
    return { brief: lines.join('\n') };
  }
  const known = briefs && briefs.size ? [...briefs.keys()].join(', ') : 'none (no plan was stored; call deliver_plan first)';
  return { error: `The plan does not name the feature ${feature}; nothing was delivered. Features in the plan: ${known}` };
}
