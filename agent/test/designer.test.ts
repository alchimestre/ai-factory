import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import test, { mock } from 'node:test';

process.env.FACTORY_TOKEN = 'designer-test-token';
// service.ts reads FACTORY_TOKEN when loaded, so both modules are imported after the variable is set.
const { createServer } = await import('../service.ts');
const { handle, checkDesign } = await import('../designer.ts');

const TOKENS = `--color-background: #ffffff; --color-surface: #f5f5f5; --color-border: #767676; --color-text: #111111; --color-text-muted: #444444;
  --color-accent: #0000aa; --color-accent-text: #ffffff; --color-success: #080; --color-warning: #a60; --color-danger: #c00;`;
const HEADINGS = '## Tokens\n\n## Layout\n\n## Components\n\n## Feedback\n\n## Accessibility\n';
const VALID = `# Design system\n\n${HEADINGS}\n:root {\n  ${TOKENS}\n}\n`;

type Answer = { text: string } | { error: string };

// A designer served on a free port with a stubbed model; `received` collects what the model was asked.
async function serving(answer: () => Promise<Answer>, caller = 'planner-0') {
  const received: string[] = [];
  const server = createServer((request, response) => handle(request, response, async (specification) => {
    received.push(specification);
    return answer();
  }));
  const { promise, resolve } = Promise.withResolvers<void>();
  server.listen(0, '127.0.0.1', resolve);
  await promise;
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const send = async (path: string, method: string, body?: string) => {
    const response = await fetch(url + path, { method, body, headers: { 'x-factory-caller': caller, 'x-factory-token': 'designer-test-token' } });
    return { status: response.status, body: (await response.json()) as Record<string, unknown> };
  };
  return { received, send, close: () => { server.closeAllConnections(); server.close(); } };
}

test('a specification gets the model markdown as the design', async () => {
  const designer = await serving(async () => ({ text: VALID }));
  const result = await designer.send('/designs', 'POST', JSON.stringify({ specification: 'A todo app' }));
  designer.close();
  assert.deepEqual(result, { status: 200, body: { design: VALID } });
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
  const long = VALID + 'x'.repeat(20_001 - VALID.length);
  const cut = await serving(async () => ({ text: long }));
  const { body } = await cut.send('/designs', 'POST', '{"specification":"a"}');
  cut.close();
  const text = body.design as string;
  assert.ok(text.startsWith(long.slice(0, 20_000)));
  assert.ok(text.length > 20_000 && text.length < 20_300);
  assert.match(text.slice(20_000), /cut/);
  const exact = VALID + 'y'.repeat(20_000 - VALID.length);
  const kept = await serving(async () => ({ text: exact }));
  assert.equal((await kept.send('/designs', 'POST', '{"specification":"a"}')).body.design, exact);
  kept.close();
});

test('checkDesign passes a complete design and one with a dark block that sets only safe overrides', () => {
  assert.deepEqual(checkDesign(VALID), []);
  assert.deepEqual(checkDesign(`${VALID}@media (prefers-color-scheme: dark) {\n:root { --color-background: #000; --color-surface: #111; --color-text: #fff; --color-text-muted: #ccc; --color-border: #888; }\n}\n`), []);
});

test('checkDesign rejects a design whose first non-blank line is a preamble, not a heading', () => {
  assert.deepEqual(checkDesign(`Here is the design.\n\n${VALID}`), ['design must start with a heading']);
});

test('checkDesign names missing and out-of-order headings, :root counts and bad tokens', () => {
  assert.deepEqual(checkDesign(VALID.replace('## Feedback', 'Feedback')), ['missing heading Feedback']);
  assert.deepEqual(checkDesign(VALID.replace('## Tokens\n\n## Layout', '## Layout\n\n## Tokens')), ['headings out of order: Layout before Tokens']);
  assert.deepEqual(checkDesign(`${VALID}:root { --extra: 1px; }\n`), ['expected one :root block, found 2']);
  assert.deepEqual(checkDesign(VALID.replace('--color-danger: #c00', '--color-danger: red')), ['--color-danger missing or not a hex value']);
});

test('checkDesign reports a contrast failure for grey on grey', () => {
  const reasons = checkDesign(VALID.replace('--color-text: #111111', '--color-text: #777777').replace('--color-background: #ffffff', '--color-background: #888888'));
  assert.ok(reasons.some((reason) => reason.startsWith('--color-text on --color-background is 1.')));
});

test('checkDesign checks a dark block against inherited light tokens', () => {
  const reasons = checkDesign(`${VALID}@media (prefers-color-scheme: dark) { :root { --color-background: #000000; } }\n`);
  assert.ok(reasons.some((reason) => /^dark: --color-text on --color-background is 1\.\d\d:1, needs 4\.5:1$/.test(reason)), reasons.join('|'));
  assert.ok(reasons.every((reason) => reason.startsWith('dark: ')));
});

test('a design that fails is asked for again with the reasons, and the second design is published when it passes', async () => {
  const bad = VALID.replace('## Tokens\n\n## Layout', '## Layout\n\n## Tokens');
  const answers = [bad, VALID];
  const designer = await serving(async () => ({ text: answers.shift() as string }));
  const result = await designer.send('/designs', 'POST', '{"specification":"a"}');
  designer.close();
  assert.deepEqual(result, { status: 200, body: { design: VALID } });
  assert.equal(designer.received.length, 2);
  assert.match(designer.received[1], /The previous design failed these checks:\nheadings out of order: Layout before Tokens/);
});

test('a design that fails twice is a 502 listing the second attempt reasons', async () => {
  const answers = [VALID.replace('## Feedback', 'Feedback'), VALID.replace('## Layout', 'Layout')];
  const designer = await serving(async () => ({ text: answers.shift() as string }));
  const result = await designer.send('/designs', 'POST', '{"specification":"a"}');
  designer.close();
  assert.deepEqual(result, { status: 502, body: { error: 'design failed its checks: missing heading Layout' } });
  assert.equal(designer.received.length, 2);
});

test('a design that passes is asked for only once', async () => {
  const designer = await serving(async () => ({ text: VALID }));
  await designer.send('/designs', 'POST', '{"specification":"a"}');
  designer.close();
  assert.equal(designer.received.length, 1);
});

test('other paths and methods are a 404', async () => {
  const designer = await serving(async () => ({ text: 'x' }));
  assert.equal((await designer.send('/other', 'POST', '{"specification":"a"}')).status, 404);
  assert.equal((await designer.send('/designs', 'GET')).status, 404);
  designer.close();
  assert.deepEqual(designer.received, []);
});
