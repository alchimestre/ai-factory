// Usage: node --env-file=.env bench/tool-calls.ts <reps> <provider/model:thinking>...
// Runs each mechanical case (integrator-style chores against fake tools) per rep per model, and prints one JSON line per run.
// A case passes when the calls the model made match what the case expects: right tools, right arguments, nothing extra.
import { builtinModels } from '@earendil-works/pi-ai/providers/all';
import type { AssistantMessage, Message, ToolCall } from '@earendil-works/pi-ai';
import { parseModelSpec } from '../agent/model.ts';
import { CASES, type Call, type ToolCase } from './tool-cases.ts';

const MAX_TURNS = 12;
const CONCURRENCY = 6;
const SYSTEM_PROMPT = 'You run chores for a software factory with the tools given. Do exactly what the request asks, '
  + 'nothing more. When a step fails, fix the cause with the tools you have if that is safe, and never force anything. '
  + 'Then reply with one line saying what you did.';

const [repsArgument, ...specs] = process.argv.slice(2);
if (!repsArgument || specs.length === 0) throw new Error('usage: node bench/tool-calls.ts <reps> <provider/model:thinking>...');
const models = builtinModels();
const runs = specs.flatMap((spec) => CASES.flatMap((toolCase) =>
  Array.from({ length: Number(repsArgument) }, (_, index) => ({ spec, toolCase, rep: index + 1 }))));
await Promise.all(Array.from({ length: CONCURRENCY }, async () => {
  for (let run = runs.shift(); run; run = runs.shift()) console.log(JSON.stringify(await runCase(run.spec, run.toolCase, run.rep)));
}));

async function runCase(spec: string, toolCase: ToolCase, rep: number) {
  const { provider, modelId, thinkingLevel } = parseModelSpec(spec);
  const model = models.getModel(provider, modelId);
  if (!model) throw new Error(`no model ${provider}/${modelId}`);
  const tools = toolCase.start();
  const messages: Message[] = [{ role: 'user', content: toolCase.request, timestamp: Date.now() }];
  const calls: Call[] = [];
  const usage = { output: 0, cost: 0 };
  const started = Date.now();
  let error: string | undefined;
  for (let turn = 0; turn < MAX_TURNS; turn++) {
    const reply: AssistantMessage = await models.complete(model, { systemPrompt: SYSTEM_PROMPT, messages, tools: tools.declarations }, { reasoning: thinkingLevel });
    usage.output += reply.usage.output;
    usage.cost += reply.usage.cost.total;
    messages.push(reply);
    if (reply.stopReason === 'error') error = reply.errorMessage;
    const toolCalls = reply.content.filter((block): block is ToolCall => block.type === 'toolCall');
    if (toolCalls.length === 0) break;
    for (const toolCall of toolCalls) messages.push(answer(toolCall, tools.call(toolCall.name, toolCall.arguments), calls));
  }
  const seconds = Math.round((Date.now() - started) / 100) / 10;
  const failure = error ?? toolCase.check(calls);
  return { label: spec, case: toolCase.name, rep, passed: !failure, failure, calls: calls.length, seconds, usage };
}

function answer(toolCall: ToolCall, result: string, calls: Call[]): Message {
  calls.push({ name: toolCall.name, args: toolCall.arguments });
  return {
    role: 'toolResult', toolCallId: toolCall.id, toolName: toolCall.name, isError: result.startsWith('error:'),
    content: [{ type: 'text', text: result }], timestamp: Date.now(),
  };
}
