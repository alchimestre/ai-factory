import { defineExtension, defineTool } from '@earendil-works/pi-durable';
import { obj, str } from '@earendil-works/pi-schema';

// The planner hands each finished section of its plan to the orchestrator, which starts the feature without waiting for the reply.
export function plannerExtension(orchestratorUrl: string) {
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
        const response = await fetch(`${orchestratorUrl}/plan/brief`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ planId, heading, text }),
          signal: AbortSignal.timeout(60_000),
        });
        if (response.ok) return { output: [{ type: 'text', text: 'published' }], isError: false };
        return { output: [{ type: 'text', text: `${response.status} ${(await response.text()).slice(0, 200)}` }], isError: true };
      } catch (error) {
        return { output: [{ type: 'text', text: `not published: ${error}` }], isError: true };
      }
    },
  });
  return defineExtension({ name: 'planner', tools: [publish] });
}
