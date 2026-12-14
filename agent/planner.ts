import { defineExtension, defineTool } from '@earendil-works/pi-durable';
import type { ConversationId } from '@earendil-works/pi-durable';
import { obj, str } from '@earendil-works/pi-schema';
import { capDesign } from './designer.ts';
import { DESIGNER_TIMEOUT_MS } from './designer-timeout.ts';
import { logger } from './service.ts';

// The part of a pi-durable Conversation the planner reads.
type EntriesApi = { entries(query: object, limit: number, cursor: unknown, context: unknown): Promise<{ readonly items: readonly { readonly model?: readonly { role: string; content: unknown }[] }[]; readonly next?: unknown }> };
// `conversationOf`: the planner conversation a tool call runs in, looked up by its id (the harness's `conversation`).
export type DesignerAccess = { url: string; conversationOf(id: ConversationId, context: unknown): Promise<EntriesApi | undefined> };
const ENTRIES_PAGE = 50;

// The plan id of the run this planner conversation serves: the last `Plan id: <id>` line of its first user message,
// where the orchestrator put it. It is never taken from the model.
async function planIdOf(api: EntriesApi, context: unknown): Promise<string | undefined> {
  let cursor: unknown;
  do {
    const page = await api.entries({ order: 'ascending' }, ENTRIES_PAGE, cursor, context);
    for (const entry of page.items) {
      const user = entry.model?.find((message) => message.role === 'user');
      if (!user) continue;
      const text = typeof user.content === 'string' ? user.content
        : (user.content as { type: string; text?: string }[]).filter((part) => part.type === 'text').map((part) => part.text).join('');
      return [...text.matchAll(/^Plan id: (\S+)\s*$/gm)].at(-1)?.[1];
    }
    cursor = page.next;
  } while (cursor !== undefined);
  return undefined;
}

const log = logger('planner');
// The plans this process requested a design for and did not lose since: it answers `already requested`, and a design that
// could not be published is asked for again. The orchestrator keeps its own record, told over HTTP.
const requestedDesigns = new Set<string>();
const NO_DESIGN = 'No design system: the designer failed. Use plain, accessible, consistent styling of your own.';

// The planner prompt without the designer rules, or with them (their marker lines dropped) when the factory has a designer.
export function plannerInstructions(prompt: string, hasDesigner: boolean): string {
  const block = /^<!-- designer -->\n([\s\S]*?)^<!-- \/designer -->\n?/gm;
  return prompt.replace(block, (_, rules: string) => (hasDesigner ? rules : ''));
}

// An Outline refusal quotes every unreadable line after the expected form; the planner needs both to republish.
const PUBLISH_ERROR_CHARS = 2000;

// The planner hands each finished section of its plan to the orchestrator, which starts the feature without waiting for the reply.
// With a designer address it can also ask for a design system, which it publishes as the `Design system` section when it arrives.
export function plannerExtension(orchestratorUrl: string, designer?: DesignerAccess) {
  const post = (path: string, body: object) => fetch(`${orchestratorUrl}${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(60_000),
  });
  const send = (planId: string, heading: string, text: string) => post('/plan/brief', { planId, heading, text });
  const publish = defineTool({
    name: 'publish_brief',
    description: 'Publish one finished section of the plan to the orchestrator, which starts delivering a feature as soon as its brief is published. '
      + 'Use only when the request carries a plan id. Returns `published`, or the error.',
    parameters: obj({
      planId: str({ description: 'The plan id from the request, exactly' }),
      heading: str({ description: 'A feature name from the specification, or `Shared skeleton`' }),
      text: str({ description: 'The section body, without the `## <heading>` line' }),
    }),
    replay: 'safe',
    execute: async ({ planId, heading, text }) => {
      try {
        const response = await send(planId, heading, text);
        if (response.ok) return { output: [{ type: 'text', text: 'published' }], isError: false };
        return { output: [{ type: 'text', text: `${response.status} ${(await response.text()).slice(0, PUBLISH_ERROR_CHARS)}` }], isError: true };
      } catch (error) {
        return { output: [{ type: 'text', text: `not published: ${error}` }], isError: true };
      }
    },
  });
  if (!designer) return defineExtension({ name: 'planner', tools: [publish] });

  // Asks the designer, then publishes its answer, or NO_DESIGN when it fails, so briefs waiting on the section go on.
  const design = async (planId: string, specification: string) => {
    const text = await designOf(planId, specification);
    // A design that could not be published is no longer requested, so a later request asks the designer again.
    try {
      const published = await send(planId, 'Design system', text ?? NO_DESIGN);
      if (!published.ok) {
        log('design not published', { planId, status: published.status });
        requestedDesigns.delete(planId);
      }
    } catch (error) {
      log('design not published', { planId, error: String(error) });
      requestedDesigns.delete(planId);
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
      });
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
      const conversation = await designer.conversationOf(api.conversationId, context);
      const planId = conversation && await planIdOf(conversation, context);
      if (planId === undefined) return { output: [{ type: 'text', text: 'no plan id in the request: no design requested' }], isError: true };
      if (requestedDesigns.has(planId)) return { output: [{ type: 'text', text: 'already requested' }], isError: false };
      // The orchestrator must know before the planner's reply can end, so a late design is waited for.
      try {
        const told = await post('/plan/design-requested', { planId });
        if (!told.ok) return { output: [{ type: 'text', text: `design not requested: ${told.status} ${(await told.text()).slice(0, 200)}` }], isError: true };
      } catch (error) {
        return { output: [{ type: 'text', text: `design not requested: ${error}` }], isError: true };
      }
      requestedDesigns.add(planId);
      void design(planId, specification);
      return { output: [{ type: 'text', text: 'requested' }], isError: false };
    },
  });
  return defineExtension({ name: 'planner', tools: [publish, requestDesign] });
}
