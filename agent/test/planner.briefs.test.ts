import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { test } from 'node:test';
import { parsePages, parseReviews } from '../brief.ts';
import { plannerExtension } from '../planner.ts';

type Result = { output: { text: string }[]; isError: boolean; control?: { terminate?: boolean } };
type Tool = { name: string; execute: (args: object, api?: object, context?: object) => Promise<Result> };

const conversation = (content: string) => async () => ({ entries: async () => ({ items: [{ kind: 'input', model: [{ role: 'user', content }] }] }) });
const toolsOf = (conversationOf: ReturnType<typeof conversation>, url = 'http://orchestrator') =>
  Object.fromEntries((plannerExtension(url, undefined, conversationOf as never) as unknown as { tools: Tool[] }).tools.map((tool) => [tool.name, tool]));
const api = { conversationId: 'run' };

const fields = {
  feature: 'greet', objective: 'Greets a visitor.', interface: 'GET /hello returns 200 "hi"', acceptance: ['GET /hello returns 200'],
  boundaries: 'No auth.', projectFacts: ['Listens on port 8080'], dependsOn: [], scope: 'S', reviews: ['code', 'safety'], sharedSkeleton: false, designSystem: false,
};
const text = (result: Result) => result.output[0].text;

const servers: Server[] = [];
test.after(() => servers.forEach((server) => (server.closeAllConnections(), server.close())));

test('in a brief request write_brief returns the rendered brief and ends the turn', async () => {
  const tools = toolsOf(conversation('Feature: greet\n\nOutline'));
  const result = await tools.write_brief.execute({ ...fields, pages: ['/', '/hello'], sharedSkeleton: true, designSystem: true }, api, {});
  assert.equal(result.isError, false);
  assert.deepEqual(result.control, { terminate: true });
  assert.equal(text(result), [
    '**Objective:** Greets a visitor.',
    '**Interface:** GET /hello returns 200 "hi"',
    '**Acceptance criteria:**',
    '- GET /hello returns 200',
    '**Boundaries:** No auth.',
    '**Project facts:**',
    '- Listens on port 8080',
    'Shared skeleton: yes',
    'Design system: yes',
    'Depends on: none',
    'Scope: S',
    'Pages: /, /hello',
    'Reviews: code, safety',
  ].join('\n'));
  assert.deepEqual(parseReviews(text(result)), ['code', 'safety']);
  assert.deepEqual(parsePages(text(result)), ['/', '/hello']);
});

test('write_brief refuses 6 acceptance criteria, an unknown review, a duplicate review and a bad page', async () => {
  const tools = toolsOf(conversation('Feature: greet'));
  const refusals = [
    { acceptance: ['1', '2', '3', '4', '5', '6'] },
    { reviews: ['code', 'perf'] },
    { reviews: ['code', 'code'] },
    { reviews: [] },
    { pages: ['settings'] },
    { pages: ['/1', '/2', '/3', '/4', '/5', '/6'] },
    { feature: 'Not A Name' },
  ];
  for (const change of refusals) {
    const result = await tools.write_brief.execute({ ...fields, ...change }, api, {});
    assert.equal(result.isError, true, JSON.stringify(change));
    assert.equal(result.control, undefined);
  }
});

test('write_brief refuses another port and quotes it, and accepts port 8080', async () => {
  const tools = toolsOf(conversation('Feature: greet'));
  for (const bad of ['Run on port 3000', 'curl http://localhost:3000/hello', 'PORT=9000 node server.js']) {
    const result = await tools.write_brief.execute({ ...fields, projectFacts: [bad] }, api, {});
    assert.equal(result.isError, true, bad);
  }
  const refused = await tools.write_brief.execute({ ...fields, projectFacts: ['Run on port 3000'] }, api, {});
  assert.match(text(refused), /port 3000/);
  const accepted = await tools.write_brief.execute({ ...fields, projectFacts: ['Run on port 8080', 'curl http://localhost:8080/hello'] }, api, {});
  assert.equal(accepted.isError, false);
});

test('write_brief refuses a start command and accepts an ordinary brief', async () => {
  const tools = toolsOf(conversation('Feature: greet'));
  for (const command of ['npm start', 'node server.js', 'yarn start']) {
    const result = await tools.write_brief.execute({ ...fields, projectFacts: [`Run it with ${command}`] }, api, {});
    assert.equal(result.isError, true, command);
    assert.match(text(result), /start command/);
  }
  const accepted = await tools.write_brief.execute({ ...fields, projectFacts: ['Node modules are installed by the factory'] }, api, {});
  assert.equal(accepted.isError, false);
});

test('write_brief refuses a dependsOn that differs from its outline line', async () => {
  const outline = 'Outline:\n- other — Depends on: none\n- greet — Depends on: other\n\nFeature: greet';
  const tools = toolsOf(conversation(`Feature: greet\n\n${outline}`));
  const refused = await tools.write_brief.execute({ ...fields, dependsOn: [] }, api, {});
  assert.equal(refused.isError, true);
  assert.match(text(refused), /dependsOn must match the outline: greet depends on other/);
  const accepted = await tools.write_brief.execute({ ...fields, dependsOn: ['other'] }, api, {});
  assert.equal(accepted.isError, false);
});

// A fake orchestrator that records every /plan/brief POST it receives, for a write_brief publish test.
async function publishServer(): Promise<{ url: string; received: { planId: string; heading: string; text: string }[] }> {
  const received: { planId: string; heading: string; text: string }[] = [];
  const server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on('data', (chunk: Buffer) => chunks.push(chunk));
    request.on('end', () => {
      received.push(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      response.writeHead(204).end();
    });
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, received };
}

test('with a plan id write_brief publishes the rendered brief under the feature name', async () => {
  const { url, received } = await publishServer();
  const tools = toolsOf(conversation('Build it\n\nPlan id: run-7'), url);
  const result = await tools.write_brief.execute(fields, api, {});
  assert.equal(text(result), 'published');
  assert.equal(result.control, undefined);
  assert.equal(received.length, 1);
  assert.equal(received[0].planId, 'run-7');
  assert.equal(received[0].heading, 'greet');
  assert.match(received[0].text, /^\*\*Objective:\*\* Greets a visitor\./);
});

test('with a brief id but no plan id, write_brief publishes the rendered brief and still ends the turn', async () => {
  const { url, received } = await publishServer();
  const tools = toolsOf(conversation('Feature: greet\n\nOutline\n\nBrief id: brief-7'), url);
  const result = await tools.write_brief.execute(fields, api, {});
  assert.equal(text(result), 'published');
  assert.deepEqual(result.control, { terminate: true });
  assert.equal(received.length, 1);
  assert.equal(received[0].planId, 'brief-7');
  assert.equal(received[0].heading, 'greet');
  assert.match(received[0].text, /^\*\*Objective:\*\* Greets a visitor\./);
});

test('finish_plan with no too-large feature renders only the assumptions and ends the turn', async () => {
  const result = await toolsOf(conversation('x')).finish_plan.execute({ assumptions: ['a', 'b'], tooLarge: [] }, api, {});
  assert.equal(text(result), '## Assumptions\n- a\n- b');
  assert.deepEqual(result.control, { terminate: true });
});

test('finish_plan lists the too-large features', async () => {
  const result = await toolsOf(conversation('x')).finish_plan.execute({ assumptions: ['a'], tooLarge: [{ feature: 'big', why: 'two subsystems' }] }, api, {});
  assert.equal(text(result), '## Assumptions\n- a\n\n## Too large\n- big: two subsystems');
});

test('with a plan id, finish_plan publishes Assumptions and Too large as two sections and still ends the turn', async () => {
  const { url, received } = await publishServer();
  const tools = toolsOf(conversation('Build it\n\nPlan id: run-7'), url);
  const result = await tools.finish_plan.execute({ assumptions: ['a'], tooLarge: [{ feature: 'big', why: 'two subsystems' }] }, api, {});
  assert.equal(text(result), 'published');
  assert.deepEqual(result.control, { terminate: true });
  assert.deepEqual(received.map((call) => [call.planId, call.heading, call.text]), [
    ['run-7', 'Assumptions', '- a'],
    ['run-7', 'Too large', '- big: two subsystems'],
  ]);
});

test('a finish_plan the orchestrator refuses returns the refusal and leaves the turn open, so the planner can publish the Outline and finish', async () => {
  const outlined = new Set<string>();
  const server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on('data', (chunk: Buffer) => chunks.push(chunk));
    request.on('end', () => {
      const { planId, heading } = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      if (heading === 'Outline') outlined.add(planId);
      if (heading !== 'Outline' && !outlined.has(planId)) return void response.writeHead(400).end('publish the Outline first');
      response.writeHead(204).end();
    });
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const tools = toolsOf(conversation('Build it\n\nPlan id: run-9'), `http://127.0.0.1:${(server.address() as AddressInfo).port}`);
  const refused = await tools.finish_plan.execute({ assumptions: [], tooLarge: [] }, api, {});
  assert.equal(refused.isError, true);
  assert.match(text(refused), /publish the Outline first/);
  assert.equal(refused.control, undefined);
  assert.equal((await tools.publish_brief.execute({ heading: 'Outline', text: '- greet — Depends on: none' }, api, {})).isError, false);
  const finished = await tools.finish_plan.execute({ assumptions: [], tooLarge: [] }, api, {});
  assert.deepEqual(finished.control, { terminate: true });
});
