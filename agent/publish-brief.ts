import type { IncomingMessage, ServerResponse } from 'node:http';
import { parseOutline, parseOutlineLine } from './plan.ts';
import { skeletonProblem, type SkeletonFile } from './skeleton.ts';
import { BadRequest, HTTP_NOT_FOUND, readJson, reply, requireCaller } from './service.ts';

const HTTP_NO_CONTENT = 204;
export const MAX_BRIEF_BODY_BYTES = 256 * 1024;
export const PLANNER = /^planner-\d+$/;

// Receives a published section of the plan; one per `deliver_plan` that is waiting, keyed by its plan id (the run's conversation id).
export type AcceptSection = (heading: string, text: string) => void;
export const waitingPlans = new Map<string, AcceptSection>();

// Receives the skeleton files of a plan; one per `deliver_plan` that is waiting, keyed like `waitingPlans`.
export type AcceptSkeleton = (files: SkeletonFile[]) => void;
export const waitingSkeletons = new Map<string, AcceptSkeleton>();
export const SKELETON_HEADING_REFUSAL = 'publish the shared skeleton with publish_skeleton';

// The plans, by plan id, whose planner requested a design system; the orchestrator drops an id when that plan's delivery ends.
export const requestedDesigns = new Set<string>();
const MAX_DESIGN_REQUEST_BODY_BYTES = 1024;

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

// Throws BadRequest when the outline names no feature or a `Depends on:` line cannot be read.
function refuseUnreadableOutline(text: string): void {
  const unreadable = text.split(/\r?\n/).filter((line) => OUTLINE_LIKE.test(line) && parseOutlineLine(line) === null);
  if (unreadable.length > 0) {
    const quoted = unreadable.map((line) => `"${line.trim()}"`).join('; ');
    throw new BadRequest(`Outline refused. Expected form: ${OUTLINE_FORM}. These lines cannot be read: ${quoted}`);
  }
  if (parseOutline(text).length === 0) throw new BadRequest(`Outline refused, it names no feature. Expected form: ${OUTLINE_FORM}`);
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
  if ((heading as string).trim().toLowerCase() === 'outline') refuseUnreadableOutline(text as string);
  accept((heading as string).trim(), text as string);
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
  accept(files as SkeletonFile[]);
  response.writeHead(HTTP_NO_CONTENT).end();
}
