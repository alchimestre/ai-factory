import type { IncomingMessage, ServerResponse } from 'node:http';
import { parseOutline, parseOutlineLine } from './plan.ts';
import { SHARED_SKELETON_LINE } from './brief.ts';
import { skeletonProblem, type SkeletonFile } from './skeleton.ts';
import { BadRequest, HTTP_NOT_FOUND, readJson, reply, requireCaller } from './service.ts';

const HTTP_NO_CONTENT = 204;
export const MAX_BRIEF_BODY_BYTES = 256 * 1024;
export const PLANNER = /^planner-\d+$/;

// Receives a published section of the plan; one per `deliver_plan` that is waiting, keyed by its plan id (the run's conversation id).
export type AcceptSection = (heading: string, text: string) => void;
export const waitingPlans = new Map<string, AcceptSection>();

// Receives the skeleton files of a plan; one per `deliver_plan` that is waiting, keyed like `waitingPlans`.
export type AcceptSkeleton = (files: SkeletonFile[]) => Promise<string | undefined>;
export const waitingSkeletons = new Map<string, AcceptSkeleton>();
// Keyed by accept, not planId: the set then drops a plan's entry with its accept function.
const skeletonsPublished = new WeakSet<AcceptSkeleton>();
const SKELETON_ALREADY_PUBLISHED = 'the shared files are already published for this plan';
export const SKELETON_HEADING_REFUSAL = 'publish the shared skeleton with publish_skeleton';
export const SKELETON_MISSING = 'This brief relies on the shared skeleton, but no skeleton was published for this plan: publish the shared files with publish_skeleton first, or set sharedSkeleton to false.';
const SHARED_SKELETON_LINE_PATTERN = new RegExp(`^${SHARED_SKELETON_LINE}$`, 'm');
export const SKELETON_DOES_NOT_BUILD = 'The shared files do not build and start on integration, so nothing was published. Fix them and call publish_skeleton again.';

// The plans, by plan id, whose planner requested a design system; the orchestrator drops an id when that plan's delivery ends.
export const requestedDesigns = new Set<string>();
const MAX_DESIGN_REQUEST_BODY_BYTES = 1024;

// The plans, by plan id, whose Outline was accepted; the skeleton and the closing sections are refused before it. The orchestrator drops an id when that plan's delivery ends.
export const outlinedPlans = new Set<string>();
const AFTER_OUTLINE_HEADINGS = new Set(['assumptions', 'too large']);
const OUTLINE_FIRST = 'publish the Outline first';

// POST /plan/design-requested: a planner tells that it asked the designer for this plan. Repeating it is harmless.
export async function recordDesignRequest(request: IncomingMessage, response: ServerResponse): Promise<void> {
  if (requireCaller(request, response, PLANNER) === undefined) return;
  const body = await readJson<{ planId: unknown }>(request, MAX_DESIGN_REQUEST_BODY_BYTES);
  const planId = body.planId;
  if (typeof planId !== 'string' || planId.trim() === '') throw new BadRequest('planId must be a non-empty string');
  if (!waitingPlans.has(planId)) return reply(response, HTTP_NOT_FOUND, { error: `no plan is waiting on ${planId}` });
  requestedDesigns.add(planId);
  response.writeHead(HTTP_NO_CONTENT).end();
}

const OUTLINE_LIKE = /^\s*[-*]\s.*depends on\s*:/i;
const OUTLINE_FORM = '- <feature-name> — Depends on: <comma-separated names | none>, where a feature name is lowercase letters, digits and hyphens, such as fix-login-redirect';

// The refusal text when a dependency names an unlisted feature or the dependencies form a cycle; undefined when the outline can be delivered.
export function checkOutline(features: { name: string; dependsOn: string[] }[]): string | undefined {
  const deps = new Map(features.map((feature) => [feature.name, feature.dependsOn]));
  const unknown: string[] = [];
  for (const feature of features) {
    for (const dependency of feature.dependsOn) if (!deps.has(dependency)) unknown.push(`${dependency} (in ${feature.name})`);
  }
  if (unknown.length > 0) {
    return `Outline refused: unknown dependencies: ${unknown.join(', ')}. Every name in Depends on must be a feature listed in the outline; add the feature or remove the dependency.`;
  }
  const done = new Set<string>();
  const path: string[] = [];
  const visit = (name: string): string[] | undefined => {
    const at = path.indexOf(name);
    if (at >= 0) return [...path.slice(at), name];
    if (done.has(name)) return undefined;
    path.push(name);
    for (const dependency of deps.get(name) ?? []) {
      const cycle = visit(dependency);
      if (cycle) return cycle;
    }
    path.pop();
    done.add(name);
    return undefined;
  };
  for (const feature of features) {
    const cycle = visit(feature.name);
    if (cycle) return `Outline refused: dependency cycle: ${cycle.join(' -> ')}. Remove one of these dependencies so every feature can be delivered after its dependencies.`;
  }
  return undefined;
}

// Throws BadRequest when the outline names no feature or a `Depends on:` line cannot be read.
function refuseUnreadableOutline(text: string): void {
  const unreadable = text.split(/\r?\n/).filter((line) => OUTLINE_LIKE.test(line) && parseOutlineLine(line) === null);
  if (unreadable.length > 0) {
    const quoted = unreadable.map((line) => `"${line.trim()}"`).join('; ');
    throw new BadRequest(`Outline refused. Expected form: ${OUTLINE_FORM}. These lines cannot be read: ${quoted}`);
  }
  if (parseOutline(text).length === 0) throw new BadRequest(`Outline refused, it names no feature. Expected form: ${OUTLINE_FORM}`);
  const refusal = checkOutline(parseOutline(text));
  if (refusal) throw new BadRequest(refusal);
}

// POST /plan/brief: a planner hands over one finished section of the plan being written.
export async function publishBrief(request: IncomingMessage, response: ServerResponse): Promise<void> {
  if (requireCaller(request, response, PLANNER) === undefined) return;
  const body = await readJson<{ planId: unknown; heading: unknown; text: unknown }>(request, MAX_BRIEF_BODY_BYTES);
  const { planId, heading, text } = body;
  for (const [name, value] of Object.entries({ planId, heading, text })) {
    if (typeof value !== 'string' || value.trim() === '') throw new BadRequest(`${name} must be a non-empty string`);
  }
  if (/[\r\n]/.test(heading as string)) throw new BadRequest('heading must be one line');
  if ((heading as string).trim().toLowerCase() === 'shared skeleton') throw new BadRequest(SKELETON_HEADING_REFUSAL);
  const accept = waitingPlans.get(planId as string);
  if (!accept) return reply(response, HTTP_NOT_FOUND, { error: `no plan is waiting on ${planId}` });
  const name = (heading as string).trim().toLowerCase();
  if (AFTER_OUTLINE_HEADINGS.has(name) && !outlinedPlans.has(planId as string)) throw new BadRequest(OUTLINE_FIRST);
  if (name === 'outline') refuseUnreadableOutline(text as string);
  if (SHARED_SKELETON_LINE_PATTERN.test((text as string).replace(/\r/g, ''))) {
    // A per-feature brief request is keyed by a brief id with no skeleton waiter: its plan's skeleton is checked when the brief is delivered.
    const skeletonAccept = waitingSkeletons.get(planId as string);
    if (skeletonAccept && !skeletonsPublished.has(skeletonAccept)) throw new BadRequest(SKELETON_MISSING);
  }
  accept((heading as string).trim(), text as string);
  if (name === 'outline') outlinedPlans.add(planId as string);
  response.writeHead(HTTP_NO_CONTENT).end();
}

// POST /plan/skeleton: a planner hands over the shared files of the plan being written.
export async function publishSkeleton(request: IncomingMessage, response: ServerResponse): Promise<void> {
  if (requireCaller(request, response, PLANNER) === undefined) return;
  const { planId, files } = await readJson<{ planId: unknown; files: unknown }>(request, MAX_BRIEF_BODY_BYTES);
  if (typeof planId !== 'string' || planId.trim() === '') throw new BadRequest('planId must be a non-empty string');
  const problem = skeletonProblem(files);
  if (problem) throw new BadRequest(problem);
  const accept = waitingSkeletons.get(planId);
  if (!accept) return reply(response, HTTP_NOT_FOUND, { error: `no plan is waiting on ${planId}` });
  if (!outlinedPlans.has(planId)) throw new BadRequest(OUTLINE_FIRST);
  if (skeletonsPublished.has(accept)) throw new BadRequest(SKELETON_ALREADY_PUBLISHED);
  skeletonsPublished.add(accept);
  const failure = await accept(files as SkeletonFile[]).catch((error: unknown) => {
    skeletonsPublished.delete(accept);
    throw error;
  });
  if (failure === undefined) return void response.writeHead(HTTP_NO_CONTENT).end();
  skeletonsPublished.delete(accept);
  throw new BadRequest(`${SKELETON_DOES_NOT_BUILD}\n\n${failure}`);
}
