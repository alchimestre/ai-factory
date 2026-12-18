import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Models } from '@earendil-works/pi-ai';
import { advisorExtension, shouldUseAdvisor } from '../advisor.ts';

test('the orchestrator with an advisor model gets the advisor', () => {
  assert.equal(shouldUseAdvisor('orchestrator', 'anthropic/claude-opus-5-5'), true);
});

test('the orchestrator without an advisor model does not', () => {
  assert.equal(shouldUseAdvisor('orchestrator', undefined), false);
  assert.equal(shouldUseAdvisor('orchestrator', ''), false);
});

test('other roles never get the advisor, even with a model set', () => {
  for (const role of ['planner', 'coder', 'reviewer', 'judge']) assert.equal(shouldUseAdvisor(role, 'anthropic/claude-opus-5-5'), false);
});

type Out = { output: { text: string }[]; isError: boolean };

// An advisor whose stubbed model answers with the given content blocks.
function consult(content: unknown[]): Promise<Out> {
  const models = {
    getModel: () => ({ id: 'm' }),
    completeSimple: async () => ({ content, stopReason: 'stop', usage: { cost: { total: 0 } } }),
  } as unknown as Models;
  const extension = advisorExtension(models, { provider: 'p', modelId: 'm', thinkingLevel: 'off' } as never, 'instructions') as unknown as { tools: { name: string; execute: (args: object, api: object, extra: object) => Promise<Out> }[] };
  return extension.tools[0].execute({ artifact: 'a', contract: 'c' }, {}, {});
}

const report = (issues: unknown[]) => [{ type: 'toolCall', id: '1', name: 'report_issues', arguments: { issues } }];
const issue = (n: number) => ({ where: `f${n}.ts`, what: 'w', breaks: 'b' });

test('issues render one line each, in order', async () => {
  const out = await consult(report([{ where: 'a.ts:3', what: 'x', breaks: 'y' }, { where: 'b.ts', what: 'p', breaks: 'q' }]));
  assert.equal(out.isError, false);
  assert.equal(out.output[0].text, 'a.ts:3: x (breaks: y)\nb.ts: p (breaks: q)');
});

test('an empty list renders No issues found. and is not an error', async () => {
  const out = await consult(report([]));
  assert.equal(out.isError, false);
  assert.equal(out.output[0].text, 'No issues found.');
});

test('eleven issues are an error', async () => {
  const out = await consult(report(Array.from({ length: 11 }, (_, n) => issue(n))));
  assert.equal(out.isError, true);
  assert.match(out.output[0].text, /^The advisor did not answer:/);
});

test('ten issues are accepted', async () => {
  const out = await consult(report(Array.from({ length: 10 }, (_, n) => issue(n))));
  assert.equal(out.isError, false);
  assert.equal(out.output[0].text.split('\n').length, 10);
});

test('no tool call is an error carrying noCall', async () => {
  const out = await consult([{ type: 'text', text: 'No issues found.' }]);
  assert.equal(out.isError, true);
  assert.match(out.output[0].text, /^The advisor did not answer:/);
});
