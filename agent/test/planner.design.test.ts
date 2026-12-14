import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { plannerExtension, plannerInstructions, type DesignerAccess } from '../planner.ts';

type Tool = { name: string; parameters?: unknown; execute: (args: object, api?: object, context?: object) => Promise<{ output: { text: string }[]; isError: boolean }> };
const allToolsOf = (extension: unknown) => (extension as { tools: Tool[] }).tools;
// The tools this file tests: publish_brief, and request_design when there is one.
const toolsOf = (extension: unknown) => allToolsOf(extension).filter((tool) => ['publish_brief', 'request_design'].includes(tool.name));

const NO_PLAN_ID = 'no-plan-id';
const conversationWith = (content: string) => ({ entries: async () => ({ items: [{ kind: 'input', model: [{ role: 'user', content }] }] }) });
// Conversation `run` holds the request of run `run`, except NO_PLAN_ID, whose request has no plan id.
const history: DesignerAccess['conversationOf'] = async (id) => conversationWith(String(id) === NO_PLAN_ID ? 'no id here' : `Build a todo app\n\nPlan id: ${id}`);
const apiOf = (run: string) => ({ conversationId: run });

const servers: Server[] = [];
test.after(() => servers.forEach((server) => (server.closeAllConnections(), server.close())));

async function serve(handler: (body: string) => Promise<{ status: number; body: string }>): Promise<{ url: string; received: string[] }> {
  const received: string[] = [];
  const server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on('data', (chunk: Buffer) => chunks.push(chunk));
    request.on('end', () => {
      const body = Buffer.concat(chunks).toString('utf8');
      received.push(body);
      void handler(body).then(({ status, body: text }) => response.writeHead(status, { 'Content-Type': 'application/json' }).end(text));
    });
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, received };
}

const prompt = readFileSync(new URL('../prompts/planner.md', import.meta.url), 'utf8');

test('with a designer the planner has request_design and its prompt carries the design rules', () => {
  const names = allToolsOf(plannerExtension('http://orchestrator', { url: 'http://designer', conversationOf: history })).map((tool) => tool.name);
  assert.deepEqual(names, ['publish_brief', 'publish_skeleton', 'write_brief', 'finish_plan', 'request_design']);
  const text = plannerInstructions(prompt, true);
  assert.match(text, /request_design/);
  assert.match(text, /Design system: yes/);
  assert.doesNotMatch(text, /<!--/);
});

test('without a designer there is no request_design tool and the prompt names neither it nor the design system', () => {
  assert.deepEqual(allToolsOf(plannerExtension('http://orchestrator')).map((tool) => tool.name), ['publish_brief', 'publish_skeleton', 'write_brief', 'finish_plan']);
  const text = plannerInstructions(prompt, false);
  assert.doesNotMatch(text, /request_design/);
  assert.doesNotMatch(text, /Design system/);
  assert.doesNotMatch(text, /<!--/);
});

test('the request_design schema has a specification and no plan or run id', () => {
  // Functions drop out of the JSON; what stays is the name, description and schema.
  const schema = JSON.stringify(toolsOf(plannerExtension('http://orchestrator', { url: 'http://designer', conversationOf: history }))[1]);
  assert.match(schema, /specification/);
  assert.doesNotMatch(schema, /plan.?id|run.?id/i);
});

test('request_design returns before the designer answers, then publishes one Design system section to the planner\'s own run', async () => {
  const orchestrator = await serve(async () => ({ status: 204, body: '' }));
  const designer = await serve(async () => {
    await sleep(100);
    return { status: 200, body: JSON.stringify({ design: '# Tokens\n## Colours' }) };
  });
  const tool = toolsOf(plannerExtension(orchestrator.url, { url: designer.url, conversationOf: history }))[1];
  // A run id the model passes is ignored: the schema does not know it.
  const result = await tool.execute({ specification: 'A todo app', planId: 'other' }, apiOf('run'), {});
  assert.equal(result.output[0].text, 'requested');
  assert.deepEqual(orchestrator.received.map((body) => JSON.parse(body)), [{ planId: 'run' }]);
  await sleep(30);
  assert.deepEqual(designer.received.map((body) => JSON.parse(body)), [{ specification: 'A todo app' }]);
  await sleep(300);
  assert.deepEqual(orchestrator.received.map((body) => JSON.parse(body)), [{ planId: 'run' }, { planId: 'run', heading: 'Design system', text: '# Tokens\n### Colours' }]);
});

test('a second request_design in the same run returns at once and does not call the designer again', async () => {
  const orchestrator = await serve(async () => ({ status: 204, body: '' }));
  const designer = await serve(async () => ({ status: 200, body: JSON.stringify({ design: '# Tokens' }) }));
  const tool = toolsOf(plannerExtension(orchestrator.url, { url: designer.url, conversationOf: history }))[1];
  assert.equal((await tool.execute({ specification: 'a' }, apiOf('twice'), {})).output[0].text, 'requested');
  const second = await tool.execute({ specification: 'b' }, apiOf('twice'), {});
  assert.equal(second.output[0].text, 'already requested');
  assert.equal(second.isError, false);
  await sleep(200);
  assert.equal(designer.received.length, 1);
  assert.equal(orchestrator.received.length, 2);
});

test('a design that could not be published can be requested again', async () => {
  // The request is accepted; only the publication of the section fails.
  const orchestrator = await serve(async (body) => (body.includes('heading') ? { status: 500, body: 'no' } : { status: 204, body: '' }));
  const designer = await serve(async () => ({ status: 200, body: JSON.stringify({ design: '# Tokens' }) }));
  const tool = toolsOf(plannerExtension(orchestrator.url, { url: designer.url, conversationOf: history }))[1];
  assert.equal((await tool.execute({ specification: 'a' }, apiOf('retry'), {})).output[0].text, 'requested');
  await sleep(200);
  const second = await tool.execute({ specification: 'a' }, apiOf('retry'), {});
  assert.equal(second.output[0].text, 'requested');
  await sleep(200);
  assert.equal(designer.received.length, 2);
});

test('a design request the orchestrator refuses or cannot receive is an error, calls no designer, and can be sent again', async () => {
  const orchestrator = await serve(async () => ({ status: 404, body: '{"error":"no plan"}' }));
  const designer = await serve(async () => ({ status: 200, body: JSON.stringify({ design: '# Tokens' }) }));
  const tool = toolsOf(plannerExtension(orchestrator.url, { url: designer.url, conversationOf: history }))[1];
  const first = await tool.execute({ specification: 'a' }, apiOf('refused'), {});
  assert.equal(first.isError, true);
  assert.doesNotMatch(first.output[0].text, /^requested$/);
  const second = await tool.execute({ specification: 'a' }, apiOf('refused'), {});
  assert.equal(second.isError, true);
  assert.notEqual(second.output[0].text, 'already requested');
  assert.equal(orchestrator.received.length, 2);
  const down = await serve(async () => ({ status: 204, body: '' }));
  const url = down.url;
  servers.pop()?.close();
  const unreachable = await toolsOf(plannerExtension(url, { url: designer.url, conversationOf: history }))[1].execute({ specification: 'a' }, apiOf('unreachable-orchestrator'), {});
  assert.equal(unreachable.isError, true);
  await sleep(50);
  assert.deepEqual(designer.received, []);
});

test('another run may ask for its own design', async () => {
  const orchestrator = await serve(async () => ({ status: 204, body: '' }));
  const designer = await serve(async () => ({ status: 200, body: JSON.stringify({ design: '# Tokens' }) }));
  const tool = toolsOf(plannerExtension(orchestrator.url, { url: designer.url, conversationOf: history }))[1];
  await tool.execute({ specification: 'a' }, apiOf('one'), {});
  await tool.execute({ specification: 'a' }, apiOf('two'), {});
  await sleep(200);
  assert.deepEqual(orchestrator.received.map((body) => JSON.parse(body).planId).sort(), ['one', 'one', 'two', 'two']);
});

test('a conversation without a plan id requests no design', async () => {
  const designer = await serve(async () => ({ status: 200, body: JSON.stringify({ design: '# Tokens' }) }));
  const tool = toolsOf(plannerExtension('http://orchestrator', { url: designer.url, conversationOf: history }))[1];
  const result = await tool.execute({ specification: 'a' }, apiOf(NO_PLAN_ID), {});
  assert.equal(result.isError, true);
  await sleep(50);
  assert.deepEqual(designer.received, []);
});

test('a design over 20,000 characters is published cut with a note; one of exactly 20,000 is published unchanged', async () => {
  const orchestrator = await serve(async () => ({ status: 204, body: '' }));
  const long = 'x'.repeat(20_001);
  const exact = 'y'.repeat(20_000);
  for (const [run, design] of [['long', long], ['exact', exact]]) {
    const designer = await serve(async () => ({ status: 200, body: JSON.stringify({ design }) }));
    await toolsOf(plannerExtension(orchestrator.url, { url: designer.url, conversationOf: history }))[1].execute({ specification: 'a' }, apiOf(run), {});
  }
  await sleep(300);
  const published = Object.fromEntries(orchestrator.received.map((body) => JSON.parse(body) as { planId: string; text: string }).filter(({ text }) => text !== undefined).map(({ planId, text }) => [planId, text]));
  assert.ok(published.long.startsWith(long.slice(0, 20_000)));
  assert.ok(published.long.length > 20_000 && published.long.length < 20_300);
  assert.match(published.long.slice(20_000), /cut/);
  assert.equal(published.exact, exact);
});

test('a designer that answers 400 or 502, or is unreachable, publishes the no-design note and the call still returns', async () => {
  const orchestrator = await serve(async () => ({ status: 204, body: '' }));
  const args = { specification: 'x' };
  for (const [index, status] of [400, 502].entries()) {
    const designer = await serve(async () => ({ status, body: '{"error":"no"}' }));
    const result = await toolsOf(plannerExtension(orchestrator.url, { url: designer.url, conversationOf: history }))[1].execute(args, apiOf(`failing-${index}`), {});
    assert.equal(result.isError, false);
    await sleep(100);
    assert.equal(designer.received.length, 1, 'the designer was called');
  }
  const closed = await serve(async () => ({ status: 200, body: '{}' }));
  const url = closed.url;
  servers.pop()?.close();
  // The designer is unreachable: the call must still have tried it, so a designer that is never called fails here.
  let attempts = 0;
  const original = globalThis.fetch;
  globalThis.fetch = ((input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
    if (String(input).startsWith(url)) attempts++;
    return original(input, init);
  }) as typeof fetch;
  try {
    const result = await toolsOf(plannerExtension(orchestrator.url, { url: url, conversationOf: history }))[1].execute(args, apiOf('unreachable'), {});
    assert.equal(result.isError, false);
    await sleep(200);
  } finally {
    globalThis.fetch = original;
  }
  assert.equal(attempts, 1);
  const published = orchestrator.received.map((body) => JSON.parse(body) as { planId: string; heading?: string; text: string }).filter(({ heading }) => heading !== undefined);
  assert.deepEqual(published.map(({ planId, heading }) => [planId, heading]).sort(), [['failing-0', 'Design system'], ['failing-1', 'Design system'], ['unreachable', 'Design system']]);
  assert.ok(published.every(({ text }) => text.startsWith('No design system')));
});
