import { defineExtension, defineTool } from '@earendil-works/pi-durable';
import type { ConversationId } from '@earendil-works/pi-durable';
import { arr, obj, opt, str } from '@earendil-works/pi-schema';
import { renderBrief, REVIEW_NAMES, SCOPES } from './brief.ts';
import { capDesign, DESIGNER_TIMEOUT_MS } from './designer.ts';
import { type EntriesApi, firstUserText } from './conversation.ts';
import { outlineOf, parseOutline } from './plan.ts';
import { logger, patientDispatcher } from './service.ts';
import { MAX_SKELETON_FILES, RELATIVE_PATH, skeletonProblem, type SkeletonFile } from './skeleton.ts';

// `conversationOf`: the planner conversation a tool call runs in, looked up by its id (the harness's `conversation`).
export type DesignerAccess = { url: string; conversationOf(id: ConversationId, context: unknown): Promise<EntriesApi | undefined> };
export type ConversationAccess = DesignerAccess['conversationOf'];

// The schema helpers have no enum or boolean: these are plain JSON-schema fragments typed as the string helper's result.
type Schema = ReturnType<typeof str>;
const raw = (schema: Record<string, unknown>) => schema as unknown as Schema;
const reply = (text: string, isError: boolean) => ({ output: [{ type: 'text' as const, text }], isError });
const NO_PLAN_ID = 'no plan id in this conversation: reply with the brief instead';
const PLAN_HEADINGS = ['outline'];

// The last `<label>: <id>` line of a conversation's first user message, where the orchestrator put it. Never taken
// from the model: `Plan id` names the plan a `publish_brief`/`write_brief`/`publish_skeleton`/`finish_plan` call joins;
// `Brief id` names the one-shot HTTP publish a standalone `write_brief` call uses instead of its A2A reply, which
// pi-durable leaves empty for a tool-call-only turn (the task's answer is the model's own text, never a tool's output).
async function lastLineValue(api: EntriesApi, context: unknown, label: string): Promise<string | undefined> {
  const text = await firstUserText(api, context);
  return text === undefined ? undefined : [...text.matchAll(new RegExp(`^${label}: (\\S+)\\s*$`, 'gm'))].at(-1)?.[1];
}

const sameNames = (first: string[], second: string[]) => new Set(first).size === new Set(second).size && first.every((name) => second.includes(name));

const log = logger('planner');
// The plans this process requested a design for and did not lose since: it answers `already requested`, and a design that
// could not be published is asked for again. The orchestrator keeps its own record, told over HTTP.
const designsAsked = new Set<string>();
const NO_DESIGN = 'No design system: the designer failed. Use plain, accessible, consistent styling of your own.';

// The planner prompt without the designer rules, or with them (their marker lines dropped) when the factory has a designer.
export function plannerInstructions(prompt: string, hasDesigner: boolean): string {
  const block = /^<!-- designer -->\n([\s\S]*?)^<!-- \/designer -->\n?/gm;
  return prompt.replace(block, (_, rules: string) => (hasDesigner ? rules : ''));
}

// An Outline refusal quotes every unreadable line after the expected form; the planner needs both to republish.
const PUBLISH_ERROR_CHARS = 2000;
const PUBLISH_TIMEOUT_MS = 60_000;
// The orchestrator answers a skeleton only after building it, within 240 s; undici closes a response not started within 300 s anyway.
const SKELETON_PUBLISH_TIMEOUT_MS = 290_000;

// The planner hands each finished section of its plan to the orchestrator, which starts the feature without waiting for the reply.
// With a designer address it can also ask for a design system, which it publishes as the `Design system` section when it arrives.
// `conversationOf` finds the planner conversation of a tool call when there is no designer to supply it.
export function plannerExtension(orchestratorUrl: string, designer?: DesignerAccess, conversationOf?: ConversationAccess) {
  const lookup = designer?.conversationOf ?? conversationOf;
  // The plan id of the conversation a tool call runs in; the call's own api when it reads entries and nothing else is wired.
  const conversationFor = async (api: unknown, context: unknown): Promise<EntriesApi | undefined> => {
    const { conversationId } = (api ?? {}) as { conversationId?: ConversationId };
    return lookup && conversationId !== undefined ? await lookup(conversationId, context) : typeof (api as EntriesApi | undefined)?.entries === 'function' ? (api as EntriesApi) : undefined;
  };
  const planIdFor = async (api: unknown, context: unknown): Promise<string | undefined> => {
    const conversation = await conversationFor(api, context);
    return conversation && lastLineValue(conversation, context, 'Plan id');
  };
  const briefIdFor = async (api: unknown, context: unknown): Promise<string | undefined> => {
    const conversation = await conversationFor(api, context);
    return conversation && lastLineValue(conversation, context, 'Brief id');
  };
  // The `Depends on` the Outline of a brief request gives `feature`; undefined when the request names no such feature.
  const outlinedDependsOn = async (api: unknown, context: unknown, feature: string): Promise<string[] | undefined> => {
    const conversation = await conversationFor(api, context);
    if (conversation === undefined) return undefined;
    const text = await firstUserText(conversation, context);
    if (text === undefined) return undefined;
    return parseOutline(outlineOf(text)).find((entry) => entry.name === feature)?.dependsOn;
  };
  const post = (path: string, body: object, timeoutMs = PUBLISH_TIMEOUT_MS) => fetch(`${orchestratorUrl}${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs),
  });
  const send = (planId: string, heading: string, text: string) => post('/plan/brief', { planId, heading, text });
  const publishSection = async (planId: string, heading: string, text: string) => {
    try {
      const response = await send(planId, heading, text);
      if (response.ok) return reply('published', false);
      return reply(`${response.status} ${(await response.text()).slice(0, PUBLISH_ERROR_CHARS)}`, true);
    } catch (error) {
      return reply(`not published: ${error}`, true);
    }
  };
  const publish = defineTool({
    name: 'publish_brief',
    description: 'Publish the `Outline` of the plan to the orchestrator. Feature briefs are published with write_brief, the shared files with publish_skeleton. '
      + 'Use only for a plan run, not a brief request. Returns `published`, or the error.',
    parameters: obj({
      heading: str({ description: '`Outline`' }),
      text: str({ description: 'The section body, without the `## <heading>` line' }),
    }),
    replay: 'safe',
    execute: async ({ heading, text }, api, context) => {
      const planId = await planIdFor(api, context);
      if (planId === undefined) return reply(NO_PLAN_ID, true);
      if (heading.trim().toLowerCase() === 'shared skeleton') return reply('publish the shared files with publish_skeleton', true);
      if (!PLAN_HEADINGS.includes(heading.trim().toLowerCase())) return reply('publish feature briefs with write_brief', true);
      return publishSection(planId, heading, text);
    },
  });
  const publishSkeleton = defineTool({
    name: 'publish_skeleton',
    description: 'Publish the shared files of the plan (entry file with its loader, build manifest) to the orchestrator, which puts those that are absent on the integration branch '
      + 'before the first feature starts and refuses every later change to them. Call it right after the outline. The orchestrator first builds and starts them on integration: '
      + 'files that fail are refused with the build log, so fix them and call it again. Returns `published`, or the error.',
    parameters: obj({
      files: arr(obj({
        path: str({ description: 'Relative path, without a leading / or .. segments', pattern: RELATIVE_PATH.source }),
        content: str({ description: 'The full file content' }),
      }), { minItems: 1, maxItems: MAX_SKELETON_FILES }),
    }),
    replay: 'safe',
    execute: async ({ files }, api, context) => {
      const planId = await planIdFor(api, context);
      if (planId === undefined) return reply(NO_PLAN_ID, true);
      const problem = skeletonProblem(files);
      if (problem) return reply(problem, true);
      try {
        const response = await post('/plan/skeleton', { planId, files: files as SkeletonFile[] }, SKELETON_PUBLISH_TIMEOUT_MS);
        if (response.ok) return reply('published', false);
        // Not truncated: the refusal ends with the build log's tail, where the error is; the launcher bounds that tail.
        return reply(`${response.status} ${await response.text()}`, true);
      } catch (error) {
        return reply(`not published: ${error}`, true);
      }
    },
  });
  const writeBrief = defineTool({
    name: 'write_brief',
    description: 'Write the brief of one feature from its fields; the brief text is rendered for you. With a plan id in the request it is published '
      + 'and returns `published`; in a brief request it is your reply and ends your turn. Returns the error when a field is refused.',
    parameters: obj({
      feature: str({ description: 'The feature name: lowercase letters, digits and hyphens' }),
      objective: str({ description: 'What the feature does, for whom, in one or two sentences: a vertical slice' }),
      interface: str({ description: 'The exact routes, parameters, status codes and bodies, or function signatures: a contract' }),
      acceptance: raw({ type: 'array', items: { type: 'string' }, minItems: 1, maxItems: 5, description: 'One specific, testable condition each, including error paths' }),
      boundaries: str({ description: 'What is out of scope and what must not change' }),
      projectFacts: arr(str({ description: 'What earlier features build that this one relies on, and each third-party dependency the feature may add, by package name: a push adding a dependency the brief does not name is refused' })),
      dependsOn: arr(str({ description: 'A feature name this one needs' })),
      scope: raw({ type: 'string', enum: [...SCOPES], description: 'XS one function, S one endpoint, M one feature slice, L several components' }),
      reviews: raw({ type: 'array', items: { type: 'string', enum: [...REVIEW_NAMES] }, minItems: 1, uniqueItems: true, description: 'Review types; ui and ux only for features a person sees, safety for input, storage, authentication or calls out' }),
      pages: opt(raw({ type: 'array', items: { type: 'string' }, maxItems: 5, description: 'For a UI feature: the paths a person visits, each starting with /' })),
      sharedSkeleton: raw({ type: 'boolean', description: 'The feature relies on the plan\'s Shared skeleton' }),
      designSystem: raw({ type: 'boolean', description: 'The feature relies on the plan\'s Design system' }),
    }),
    replay: 'safe',
    execute: async (args, api, context) => {
      const rendered = renderBrief(args);
      if ('error' in rendered) return reply(rendered.error, true);
      // renderBrief already confirmed `feature` is a non-empty string matching FEATURE_PATTERN.
      const feature = args && typeof args === 'object' && 'feature' in args && typeof args.feature === 'string' ? args.feature : '';
      const listedDependsOn = await outlinedDependsOn(api, context, feature);
      if (listedDependsOn && !sameNames(listedDependsOn, args.dependsOn)) {
        return reply(`dependsOn must match the outline: ${feature} depends on ${listedDependsOn.join(', ') || 'none'}, not ${args.dependsOn.join(', ') || 'none'}`, true);
      }
      const planId = await planIdFor(api, context);
      if (planId !== undefined) return publishSection(planId, feature, rendered.brief);
      const briefId = await briefIdFor(api, context);
      if (briefId === undefined) return { ...reply(rendered.brief, false), control: { terminate: true as const } };
      return { ...(await publishSection(briefId, feature, rendered.brief)), control: { terminate: true as const } };
    },
  });
  const finishPlan = defineTool({
    name: 'finish_plan',
    description: 'Finish the plan once the outline, the shared skeleton and every brief are published: this is your reply and ends your turn.',
    parameters: obj({
      assumptions: arr(str({ description: 'An open contract you settled, one line' })),
      tooLarge: arr(obj({
        feature: str({ description: 'A feature that should be split' }),
        why: str({ description: 'Why it should be split' }),
      })),
    }),
    replay: 'safe',
    execute: async ({ assumptions, tooLarge }, api, context) => {
      const assumptionsText = assumptions.map((line) => `- ${line}`).join('\n');
      const tooLargeText = tooLarge.map(({ feature, why }) => `- ${feature}: ${why}`).join('\n');
      const planId = await planIdFor(api, context);
      // No plan id: fall back to the rendered text itself, as before publishing existed.
      if (planId === undefined) {
        const parts = [`## Assumptions\n${assumptionsText}`];
        if (tooLarge.length) parts.push(`## Too large\n${tooLargeText}`);
        return { ...reply(parts.join('\n\n'), false), control: { terminate: true as const } };
      }
      const assumptionsResult = await publishSection(planId, 'Assumptions', assumptionsText);
      const result = assumptionsResult.isError || !tooLarge.length ? assumptionsResult : await publishSection(planId, 'Too large', tooLargeText);
      return result.isError ? result : { ...result, control: { terminate: true as const } };
    },
  });
  if (!designer) return defineExtension({ name: 'planner', tools: [publish, publishSkeleton, writeBrief, finishPlan] });

  // Asks the designer, then publishes its answer, or NO_DESIGN when it fails, so briefs waiting on the section go on.
  const design = async (planId: string, specification: string) => {
    const text = await designOf(planId, specification);
    // A design that could not be published is no longer requested, so a later request asks the designer again.
    try {
      const published = await send(planId, 'Design system', text ?? NO_DESIGN);
      if (!published.ok) {
        log('design not published', { planId, status: published.status });
        designsAsked.delete(planId);
      }
    } catch (error) {
      log('design not published', { planId, error: String(error) });
      designsAsked.delete(planId);
    }
  };
  // The designer's design system ready to publish, or undefined after logging the failure.
  const designOf = async (planId: string, specification: string): Promise<string | undefined> => {
    try {
      const response = await fetch(`${designer.url}/designs`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ specification }),
        signal: AbortSignal.timeout(DESIGNER_TIMEOUT_MS),
        dispatcher: patientDispatcher(DESIGNER_TIMEOUT_MS),
      } as RequestInit);
      if (!response.ok) return void log('design failed', { planId, status: response.status });
      const { design: text } = (await response.json()) as { design?: unknown };
      if (typeof text !== 'string' || !text.trim()) return void log('design failed', { planId, error: 'the designer sent no design' });
      // A `## ` line inside the section would read as a new plan section, i.e. a feature to deliver.
      return capDesign(text).replace(/^## /gm, '### ');
    } catch (error) {
      log('design failed', { planId, error: String(error) });
      return undefined;
    }
  };
  const requestDesign = defineTool({
    name: 'request_design',
    description: 'Ask the designer for a design system, only when the specification describes pages, screens or components a person sees. '
      + 'Returns `requested` at once; the design system is published as the `Design system` section when the designer answers.',
    parameters: obj({
      specification: str({ description: 'The specification text, as you received it' }),
    }),
    replay: 'safe',
    execute: async ({ specification }, api, context) => {
      const planId = await planIdFor(api, context);
      if (planId === undefined) return { output: [{ type: 'text', text: 'no plan id in the request: no design requested' }], isError: true };
      if (designsAsked.has(planId)) return { output: [{ type: 'text', text: 'already requested' }], isError: false };
      // The orchestrator must know before the planner's reply can end, so a late design is waited for.
      try {
        const told = await post('/plan/design-requested', { planId });
        if (!told.ok) return { output: [{ type: 'text', text: `design not requested: ${told.status} ${(await told.text()).slice(0, 200)}` }], isError: true };
      } catch (error) {
        return { output: [{ type: 'text', text: `design not requested: ${error}` }], isError: true };
      }
      designsAsked.add(planId);
      void design(planId, specification);
      return { output: [{ type: 'text', text: 'requested' }], isError: false };
    },
  });
  return defineExtension({ name: 'planner', tools: [publish, publishSkeleton, writeBrief, finishPlan, requestDesign] });
}
