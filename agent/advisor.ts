import { randomUUID } from 'node:crypto';
import { defineExtension, defineTool, type ToolExecutionResult } from '@earendil-works/pi-durable';
import { arr, obj, str } from '@earendil-works/pi-schema';
import type { Models, Tool } from '@earendil-works/pi-ai';
import { reportSpend, spendOf, waitForQuota } from './quota-client.ts';
import { recordLlm, usageOf } from './telemetry.ts';
import type { ModelSpec } from './model.ts';

// Only the orchestrator, and only with an advisor model configured, gets the advisor tool.
export function shouldUseAdvisor(role: string, advisorModel: string | undefined): boolean {
  return role === 'orchestrator' && typeof advisorModel === 'string' && advisorModel !== '';
}

const MAX_ISSUES = 10;

const ISSUES_TOOL = {
  name: 'report_issues',
  description: `Report what is wrong with the artifact, most severe first, at most ${MAX_ISSUES} issues. Give an empty list when there is nothing wrong.`,
  parameters: obj({
    issues: arr(obj({
      where: str({ description: 'Where in the artifact' }),
      what: str({ description: 'What is wrong' }),
      breaks: str({ description: 'Which part of the contract it breaks' }),
    }), { maxItems: MAX_ISSUES }),
  }),
};

// The reply text for the issues the advisor reported, or the reason they are unusable.
function renderIssues(args: Record<string, unknown>): { text: string } | { error: string } {
  const issues = args.issues;
  if (!Array.isArray(issues)) return { error: 'no issues list' };
  if (issues.length > MAX_ISSUES) return { error: `${issues.length} issues, at most ${MAX_ISSUES} allowed` };
  const lines: string[] = [];
  for (const issue of issues) {
    const { where, what, breaks } = (issue ?? {}) as Record<string, unknown>;
    if (typeof where !== 'string' || typeof what !== 'string' || typeof breaks !== 'string') return { error: 'malformed issue' };
    lines.push(`${where}: ${what} (breaks: ${breaks})`);
  }
  return { text: lines.join('\n') || 'No issues found.' };
}

// The advisor is a fresh-context, different-model reviewer that the orchestrator consults; it sees only what it is given.
export function advisorExtension(models: Models, spec: ModelSpec, instructions: string) {
  if (!models.getModel(spec.provider, spec.modelId)) throw new Error(`no advisor model ${spec.provider}/${spec.modelId}`);
  const consult = defineTool({
    name: 'consult_advisor',
    description: 'Ask an independent reviewer, another model with no access to this conversation, to find what is wrong '
      + 'with an artifact against its contract. Returns its findings. Pass only the artifact and the contract, never your conclusion.',
    parameters: obj({
      artifact: str({ description: 'What to review: a plan, briefs, a design, or a delivery outcome' }),
      contract: str({ description: 'What it must satisfy: the specification, or the brief' }),
    }),
    replay: 'safe',
    execute: async ({ artifact, contract }) => {
      const call = await askForCall(models, spec, instructions, `ARTIFACT:\n${artifact}\n\nCONTRACT:\n${contract}`, ISSUES_TOOL, 'advisor');
      const answer = 'error' in call ? call : renderIssues(call.args);
      return 'error' in answer ? result(`The advisor did not answer: ${answer.error}`, true) : result(answer.text);
    },
  });
  return defineExtension({ name: 'advisor', tools: [consult] });
}

// One fresh-context completion: no history, no tools.
export async function askModel(models: Models, spec: ModelSpec, instructions: string, content: string, role: string, feature?: string, images: string[] = []): Promise<{ text: string } | { error: string }> {
  const model = models.getModel(spec.provider, spec.modelId);
  if (!model) throw new Error(`no model ${spec.provider}/${spec.modelId}`);
  const reasoning = spec.thinkingLevel === 'off' ? undefined : spec.thinkingLevel;
  await waitForQuota(spec.provider);
  const started = Date.now();
  // Each fresh-context call is its own one-shot conversation, so it gets its own session id rather than sharing one across calls.
  const answer = await models.completeSimple(model, { systemPrompt: instructions, messages: [{ role: 'user', content: images.length ? [{ type: 'text' as const, text: content }, ...images.map((data) => ({ type: 'image' as const, data, mimeType: 'image/png' }))] : content, timestamp: started }] }, { reasoning, sessionId: randomUUID() });
  await reportSpend(spec.provider, spendOf(answer.usage));
  const text = answer.content.filter((block) => block.type === 'text').map((block) => block.text).join('');
  const call = { role, provider: spec.provider, model: spec.modelId, stopReason: answer.stopReason, durationMs: Date.now() - started, ...usageOf(answer.usage) };
  recordLlm(call, feature);
  if (answer.stopReason === 'error' || !text) return { error: answer.errorMessage ?? answer.stopReason };
  return { text };
}

// One fresh-context completion that must answer through `tool`: the arguments of its first call, or the reason there is none.
export async function askForCall(models: Models, spec: ModelSpec, instructions: string, content: string, tool: Pick<Tool, 'name' | 'description' | 'parameters'>, role: string, feature?: string, images: string[] = []): Promise<{ args: Record<string, unknown> } | { error: string }> {
  try {
    const model = models.getModel(spec.provider, spec.modelId);
    if (!model) throw new Error(`no model ${spec.provider}/${spec.modelId}`);
    const reasoning = spec.thinkingLevel === 'off' ? undefined : spec.thinkingLevel;
    await waitForQuota(spec.provider);
    const started = Date.now();
    const message = { role: 'user' as const, content: images.length ? [{ type: 'text' as const, text: content }, ...images.map((data) => ({ type: 'image' as const, data, mimeType: 'image/png' }))] : content, timestamp: started };
    const answer = await models.completeSimple(model, { systemPrompt: instructions, messages: [message], tools: [{ name: tool.name, description: tool.description, parameters: tool.parameters }] }, { reasoning, sessionId: randomUUID() });
    await reportSpend(spec.provider, spendOf(answer.usage));
    recordLlm({ role, provider: spec.provider, model: spec.modelId, stopReason: answer.stopReason, durationMs: Date.now() - started, ...usageOf(answer.usage) }, feature);
    const call = answer.content.find((block) => block.type === 'toolCall' && block.name === tool.name);
    if (call && call.type === 'toolCall') return { args: call.arguments };
    return { error: answer.stopReason === 'error' ? answer.errorMessage ?? answer.stopReason : `no ${tool.name} call` };
  } catch (error) {
    return { error: String(error) };
  }
}

function result(text: string, isError = false): ToolExecutionResult {
  return { output: [{ type: 'text', text }], isError };
}
