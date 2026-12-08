import { defineExtension, defineTool, type ToolExecutionResult } from '@earendil-works/pi-durable';
import { obj, str } from '@earendil-works/pi-schema';
import type { Models } from '@earendil-works/pi-ai';
import type { ModelSpec } from './model.ts';

// The advisor is a fresh-context, different-model reviewer the orchestrator consults; it sees only what it is given.
export function advisorExtension(models: Models, spec: ModelSpec, instructions: string) {
  const model = models.getModel(spec.provider, spec.modelId);
  if (!model) throw new Error(`no advisor model ${spec.provider}/${spec.modelId}`);
  const reasoning = spec.thinkingLevel === 'off' ? undefined : spec.thinkingLevel;
  const consult = defineTool({
    name: 'consult_advisor',
    description: 'Ask an independent reviewer, another model with no access to this conversation, to find what is wrong '
      + 'with an artifact against its contract. Returns its findings. Pass only the artifact and the contract, never your conclusion.',
    parameters: obj({
      artifact: str({ description: 'What to review: the feature list and briefs, or a delivery outcome' }),
      contract: str({ description: 'What it must satisfy: the specification, or the brief the delivery had to meet' }),
    }),
    replay: 'safe',
    execute: async ({ artifact, contract }) => {
      const content = `ARTIFACT:\n${artifact}\n\nCONTRACT:\n${contract}`;
      const answer = await models.completeSimple(model, { systemPrompt: instructions, messages: [{ role: 'user', content, timestamp: Date.now() }] }, { reasoning });
      const text = answer.content.filter((block) => block.type === 'text').map((block) => block.text).join('');
      if (answer.stopReason === 'error' || !text) return result(`The advisor did not answer: ${answer.errorMessage ?? answer.stopReason}`, true);
      return result(text);
    },
  });
  return defineExtension({ name: 'advisor', tools: [consult] });
}

function result(text: string, isError = false): ToolExecutionResult {
  return { output: [{ type: 'text', text }], isError };
}
