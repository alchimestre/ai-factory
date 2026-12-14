import assert from 'node:assert/strict';
import { createServer as createHttpServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';

const TOKEN = 'factory-test-token';
process.env.FACTORY_TOKEN = TOKEN;
// service.ts reads FACTORY_TOKEN when loaded, so everything that imports it is loaded after the variable is set.
const { createServer } = await import('../service.ts');
const { publishBrief, recordDesignRequest, requestedDesigns, waitingPlans } = await import('../publish-brief.ts');
const { plannerExtension } = await import('../planner.ts');
const { deliverPlan } = await import('../deliver-plan.ts');

// The orchestrator's plan endpoint, as agent.ts routes it.
const orchestrator = createServer((request, response) => {
  if (request.url === '/plan/design-requested') return recordDesignRequest(request, response);
  return publishBrief(request, response);
});
await new Promise<void>((resolve) => orchestrator.listen(0, '127.0.0.1', resolve));
const url = `http://127.0.0.1:${(orchestrator.address() as AddressInfo).port}`;

const designServers: Server[] = [];
test.after(() => {
  for (const server of [orchestrator, ...designServers]) (server.closeAllConnections(), server.close());
});

// This process is the planner: its requests to the orchestrator carry the planner's identity.
const realFetch = globalThis.fetch;
globalThis.fetch = ((input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
  if (!String(input).startsWith(url)) return realFetch(input, init);
  return realFetch(input, { ...init, headers: { ...(init?.headers as Record<string, string>), 'x-factory-caller': 'planner-0', 'x-factory-token': TOKEN } });
}) as typeof fetch;
test.after(() => void (globalThis.fetch = realFetch));

function post(path: string, body: unknown): Promise<Response> {
  const headers = { 'x-factory-caller': 'planner-0', 'x-factory-token': TOKEN };
  return realFetch(`${url}${path}`, { method: 'POST', headers, body: typeof body === 'string' ? body : JSON.stringify(body) });
}

test('the route answers 204, again 204, 400 for a bad body and 404 for an unknown plan', async () => {
  waitingPlans.set('route-run', () => {});
  assert.equal((await post('/plan/design-requested', { planId: 'route-run' })).status, 204);
  assert.equal((await post('/plan/design-requested', { planId: 'route-run' })).status, 204);
  assert.ok(requestedDesigns.has('route-run'));
  for (const body of ['{nope', '[]', {}, { planId: '' }, { planId: 7 }]) {
    assert.equal((await post('/plan/design-requested', body)).status, 400, JSON.stringify(body));
  }
  assert.equal((await post('/plan/design-requested', { planId: 'nobody' })).status, 404);
  assert.ok(!requestedDesigns.has('nobody'));
  waitingPlans.delete('route-run');
  requestedDesigns.delete('route-run');
  assert.equal((await post('/plan/design-requested', { planId: 'route-run' })).status, 404);
});

// A designer that answers once `release` is called.
async function designer() {
  let release = () => {};
  const held = new Promise<void>((resolve) => (release = resolve));
  const server = createHttpServer((request, response) => {
    request.resume();
    request.on('end', () => void held.then(() => response.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ design: '# Tokens' }))));
  });
  designServers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, release };
}

type Tool = { name: string; execute: (args: object, api?: object, context?: object) => Promise<{ output: { text: string }[]; isError: boolean }> };
const history = async (id: unknown) => ({ entries: async () => ({ items: [{ kind: 'input', model: [{ role: 'user', content: `Build an app\n\nPlan id: ${String(id)}` }] }] }) });

// Delivers plan `run` the way the orchestrator wires it: sections arrive over HTTP, the reply is held until `endReply`.
function delivering(run: string, delivered: Record<string, string>) {
  let endReply = () => {};
  const held = new Promise<void>((resolve) => (endReply = resolve));
  const done = deliverPlan({
    reply: held.then(() => '## Assumptions\n- one\n'),
    subscribe: (accept) => {
      waitingPlans.set(run, accept);
      return () => void (waitingPlans.get(run) === accept && waitingPlans.delete(run));
    },
    designRequested: () => requestedDesigns.has(run),
    designWaitMs: 60_000,
    deliver: async (feature, brief) => {
      delivered[feature] = brief;
      return { text: `Delivered ${feature}`, isError: false, delivered: true, integrated: true, branch: `b/${feature}`, sha: 'a'.repeat(40) };
    },
    store: async () => {},
  }).finally(() => requestedDesigns.delete(run));
  return { done, endReply };
}

test('a design requested over HTTP and published after the planner\'s reply ended is used; one never requested is refused at once', async () => {
  const slowDesigner = await designer();
  const tools = (plannerExtension(url, { url: slowDesigner.url, conversationOf: async (id) => history(id) as never }) as unknown as { tools: Tool[] }).tools;
  const publish = tools.find((tool) => tool.name === 'publish_brief') as Tool;
  const requestDesign = tools.find((tool) => tool.name === 'request_design') as Tool;
  // Only the Outline and the Shared skeleton go through publish_brief; feature briefs go through write_brief.
  const write = tools.find((tool) => tool.name === 'write_brief') as Tool;
  const brief = 'Objective.\nDesign system: yes';
  const fields = { feature: 'alpha', objective: 'Objective.', interface: 'none', acceptance: ['works'], boundaries: 'none', projectFacts: [], dependsOn: [], scope: 'S', reviews: ['code'], sharedSkeleton: false };

  // Path 1: requested, reply ends, design published afterwards.
  const delivered: Record<string, string> = {};
  const first = delivering('e2e-requested', delivered);
  assert.equal((await publish.execute({ heading: 'alpha', text: brief }, { conversationId: 'e2e-requested' }, {})).output[0].text, 'publish feature briefs with write_brief');
  assert.equal((await write.execute({ ...fields, designSystem: true }, { conversationId: 'e2e-requested' }, {})).output[0].text, 'published');
  assert.equal((await requestDesign.execute({ specification: 'A todo app' }, { conversationId: 'e2e-requested' }, {})).output[0].text, 'requested');
  first.endReply();
  await sleep(30);
  assert.deepEqual(delivered, {});
  slowDesigner.release();
  await first.done;
  assert.match(delivered.alpha, /^# Tokens$/m);
  assert.equal((await post('/plan/design-requested', { planId: 'e2e-requested' })).status, 404);
  assert.ok(!requestedDesigns.has('e2e-requested'));

  // Path 2: no design requested, so the brief is refused without the 60 s wait.
  const refused: Record<string, string> = {};
  const second = delivering('e2e-unrequested', refused);
  assert.equal((await write.execute({ ...fields, designSystem: true }, { conversationId: 'e2e-unrequested' }, {})).output[0].text, 'published');
  second.endReply();
  const started = Date.now();
  const text = await second.done;
  assert.ok(Date.now() - started < 5_000);
  assert.deepEqual(refused, {});
  assert.match(text, /alpha: The brief of alpha relies on the design system/);
});
