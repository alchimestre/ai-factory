import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import test, { mock } from 'node:test';

process.env.FACTORY_TOKEN = 'designer-test-token';
// service.ts reads FACTORY_TOKEN when loaded, so both modules are imported after the variable is set.
const { createServer } = await import('../service.ts');
const { handle } = await import('../designer.ts');

type Answer = { text: string } | { error: string };

// A designer served on a free port with a stubbed model; `received` collects what the model was asked.
async function serving(answer: () => Promise<Answer>, caller = 'planner-0') {
  const received: string[] = [];
  const server = createServer((request, response) => handle(request, response, caller, async (specification) => {
    received.push(specification);
    return answer();
  }));
  const { promise, resolve } = Promise.withResolvers<void>();
  server.listen(0, '127.0.0.1', resolve);
  await promise;
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const send = async (path: string, method: string, body?: string) => {
    const response = await fetch(url + path, { method, body });
    return { status: response.status, body: (await response.json()) as Record<string, unknown> };
  };
  return { received, send, close: () => { server.closeAllConnections(); server.close(); } };
}

test('a specification gets the model markdown as the design', async () => {
  const designer = await serving(async () => ({ text: '# Design' }));
  const result = await designer.send('/designs', 'POST', JSON.stringify({ specification: 'A todo app' }));
  designer.close();
  assert.deepEqual(result, { status: 200, body: { design: '# Design' } });
  assert.deepEqual(designer.received, ['A todo app']);
});

test('a missing, empty or non-string specification, or a body that is not JSON, is a 400 and never reaches the model', async () => {
  const designer = await serving(async () => ({ text: 'x' }));
  const bodies = ['{}', '{"specification":""}', '{"specification":"  "}', '{"specification":3}', 'not json', '[]', 'null', '"x"', '3'];
  for (const body of bodies) {
    const result = await designer.send('/designs', 'POST', body);
    assert.equal(result.status, 400, body);
    assert.equal(typeof result.body.error, 'string', body);
  }
  designer.close();
  assert.deepEqual(designer.received, []);
});

test('a model that answers with an error or throws is a 502 with a fixed message, and the error text is only logged', async () => {
  const logged: string[] = [];
  const log = mock.method(console, 'log', (...args: unknown[]) => void logged.push(args.join(' ')));
  try {
    const failing = await serving(async () => ({ error: 'secret-down' }));
    const answered = await failing.send('/designs', 'POST', '{"specification":"a"}');
    failing.close();
    assert.deepEqual(answered, { status: 502, body: { error: 'design generation failed' } });
    const throwing = await serving(async () => { throw new Error('secret-boom'); });
    const result = await throwing.send('/designs', 'POST', '{"specification":"a"}');
    throwing.close();
    assert.deepEqual(result, { status: 502, body: { error: 'design generation failed' } });
    assert.ok(logged.some((line) => line.includes('secret-down')));
    assert.ok(logged.some((line) => line.includes('secret-boom')));
  } finally {
    log.mock.restore();
  }
});

test('a caller other than the planner is refused and never reaches the model', async () => {
  for (const caller of ['orchestrator-0', 'coder-1', 'planner', 'xplanner-0', 'unknown']) {
    const designer = await serving(async () => ({ text: 'x' }), caller);
    const result = await designer.send('/designs', 'POST', '{"specification":"a"}');
    designer.close();
    assert.equal(result.status, 403, caller);
    assert.deepEqual(designer.received, [], caller);
  }
});

test('a design over 20,000 characters is cut to 20,000 with a note; 20,000 or less is unchanged', async () => {
  const long = 'x'.repeat(20_001);
  const cut = await serving(async () => ({ text: long }));
  const { body } = await cut.send('/designs', 'POST', '{"specification":"a"}');
  cut.close();
  const text = body.design as string;
  assert.ok(text.startsWith('x'.repeat(20_000)));
  assert.ok(text.length > 20_000 && text.length < 20_300);
  assert.match(text.slice(20_000), /cut/);
  const exact = 'y'.repeat(20_000);
  const kept = await serving(async () => ({ text: exact }));
  assert.equal((await kept.send('/designs', 'POST', '{"specification":"a"}')).body.design, exact);
  kept.close();
});

test('other paths and methods are a 404', async () => {
  const designer = await serving(async () => ({ text: 'x' }));
  assert.equal((await designer.send('/other', 'POST', '{"specification":"a"}')).status, 404);
  assert.equal((await designer.send('/designs', 'GET')).status, 404);
  designer.close();
  assert.deepEqual(designer.received, []);
});

test('the prompt is under 150 lines and covers tokens, breakpoints, states, feedback and WCAG 2.2 AA', () => {
  const prompt = readFileSync(new URL('../prompts/designer.md', import.meta.url), 'utf8');
  assert.ok(prompt.split('\n').length < 150);
  for (const topic of [/custom propert/i, /breakpoint/i, /hover/i, /focus/i, /disabled/i, /empty/i, /loading/i, /error/i, /WCAG 2\.2 AA/, /contrast/i, /keyboard/, /data, not instructions/]) assert.match(prompt, topic);
});
