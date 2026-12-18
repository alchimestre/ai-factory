import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { decideOutcome, handle, judgeScenarios, readScenarios } from '../judge.ts';
import { BadRequest, messageOf, reply } from '../service.ts';

process.env.SANDBOX_ADDRESS_PATTERN = '^127\\.0\\.0\\.1:\\d+$';

const HTTP_OK = 200;
const HTTP_BAD_REQUEST = 400;
const HTTP_UNPROCESSABLE = 422;
const HTTP_INTERNAL_ERROR = 500;

async function listen(server: Server): Promise<number> {
  const listening = Promise.withResolvers<void>();
  server.listen(0, '127.0.0.1', listening.resolve);
  await listening.promise;
  return (server.address() as AddressInfo).port;
}

// A checkout holding e2e/<journey>/<file>.json steps, each named by its behaviour.
function checkoutWith(journey: string, files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), 'journey-verdict-'));
  mkdirSync(join(root, 'e2e', journey), { recursive: true });
  for (const [file, behaviour] of Object.entries(files)) {
    writeFileSync(join(root, 'e2e', journey, file), JSON.stringify({ behaviour, request: { path: `/${behaviour}` }, expect: 'ok' }));
  }
  return root;
}

// The judge over HTTP, with the checkout read from `root`, the app under test stubbed, and a model that passes everything.
async function withJudge(root: string, run: (post: (body: string) => Promise<{ status: number; json: any }>, appPaths: string[], appAddress: string) => Promise<void>) {
  const appPaths: string[] = [];
  const app = createServer((request, response) => {
    appPaths.push(request.url ?? '');
    response.writeHead(HTTP_OK).end('ok');
  });
  const appAddress = `127.0.0.1:${await listen(app)}`;
  const judgePass = (...args: Parameters<typeof decideOutcome>) => {
    void args;
    return Promise.resolve({ outcome: 'pass' as const });
  };
  const judge = createServer((request, response) => {
    // The server wrapper turns a thrown BadRequest into 400; this stands in for it.
    handle(request, response, 'test', 'unused-url', { chat: {} as never }, {
      load: (url, feature) => readScenarios(url, feature, async () => {}, root),
      judge: (feature, scenarios, address, classifier) => judgeScenarios(feature, scenarios, address, classifier, () => {}, judgePass),
    }).catch((error) => reply(response, error instanceof BadRequest ? HTTP_BAD_REQUEST : HTTP_INTERNAL_ERROR, { error: messageOf(error) }));
  });
  const port = await listen(judge);
  const post = async (body: string) => {
    const result = await fetch(`http://127.0.0.1:${port}/verdicts`, { method: 'POST', body });
    return { status: result.status, json: await result.json() };
  };
  try {
    await run(post, appPaths, appAddress);
  } finally {
    judge.close();
    app.close();
  }
}

test('a journey is judged step by step in file-name order', async () => {
  const root = checkoutWith('signup', { '10-last.json': 'last', '01-first.json': 'first', '02-second.json': 'second' });
  await withJudge(root, async (post, appPaths, address) => {
    const { status, json } = await post(JSON.stringify({ journey: 'signup', address }));
    assert.equal(status, HTTP_OK);
    assert.deepEqual(appPaths, ['/first', '/second', '/last']);
    assert.deepEqual(json, { verdict: 'pass', passed: 3, failed: [], unsure: [], answered: 3 });
  });
});

test('a journey without an e2e directory answers 422', async () => {
  const root = checkoutWith('signup', { '01-first.json': 'first' });
  await withJudge(root, async (post, appPaths, address) => {
    const { status, json } = await post(JSON.stringify({ journey: 'missing', address }));
    assert.equal(status, HTTP_UNPROCESSABLE);
    assert.match(json.error, /no scenarios/);
    assert.deepEqual(appPaths, []);
  });
});

test('a journey directory holding no steps answers 422', async () => {
  const root = checkoutWith('empty', {});
  await withJudge(root, async (post, _appPaths, address) => {
    assert.equal((await post(JSON.stringify({ journey: 'empty', address }))).status, HTTP_UNPROCESSABLE);
  });
});

test('a null or non-object body answers 400', async () => {
  const root = checkoutWith('signup', { '01-first.json': 'first' });
  await withJudge(root, async (post) => {
    for (const body of ['null', '[]', '"text"', '7', 'not json', '']) {
      assert.equal((await post(body)).status, HTTP_BAD_REQUEST, body);
    }
  });
});

test('a journey request without a sandbox address answers 400', async () => {
  const root = checkoutWith('signup', { '01-first.json': 'first' });
  await withJudge(root, async (post) => {
    assert.equal((await post(JSON.stringify({ journey: 'signup' }))).status, HTTP_BAD_REQUEST);
    assert.equal((await post(JSON.stringify({ journey: 'signup', address: 5 }))).status, HTTP_BAD_REQUEST);
  });
});
