import assert from 'node:assert/strict';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { CoderPool, codersOf } from '../coder-pool.ts';
import { fillSpecification, orchestratorExtension } from '../orchestrator.ts';

type Entry = { kind: string; model?: object[] };

const NONE = 'No specification found: the conversation has no user message to read it from.';

// Each page is returned in turn; a page's `next` is its index plus one, absent on the last.
async function hook(pages: Entry[][], name = 'deliver_plan') {
  const queries: unknown[][] = [];
  const entries = async (...args: unknown[]) => {
    queries.push(args);
    const index = args[2] === undefined ? 0 : Number(args[2]);
    return { items: pages[index] ?? [], next: index + 1 < pages.length ? index + 1 : undefined };
  };
  const context = { marker: 'context' };
  const result = await fillSpecification({ name }, { entries } as unknown as Parameters<typeof fillSpecification>[1], context as unknown as Parameters<typeof fillSpecification>[2]);
  return { result, queries, context };
}

test('a deliver_plan call gets the first user entry text as its specification', async () => {
  const { result, queries, context } = await hook([[
    { kind: 'input', model: [{ role: 'user', content: 'Build  a thing\n' }] },
    { kind: 'input', model: [{ role: 'user', content: 'later' }] },
  ]]);
  assert.deepEqual(result, { arguments: { specification: 'Build  a thing\n' } });
  assert.deepEqual(queries[0][0], { order: 'ascending' });
  assert.equal(queries[0][3], context);
});

test('entries without a model or a user message are skipped', async () => {
  const { result } = await hook([[
    { kind: 'event' },
    { kind: 'output', model: [{ role: 'assistant', content: 'ok' }] },
    { kind: 'input', model: [{ role: 'user', content: 'spec' }] },
  ]]);
  assert.deepEqual(result, { arguments: { specification: 'spec' } });
});

test('array content gives the concatenated text parts and ignores other parts', async () => {
  const { result } = await hook([[{ kind: 'input', model: [{ role: 'user', content: [{ type: 'text', text: 'one ' }, { type: 'image', data: 'x' }, { type: 'text', text: 'two' }] }] }]]);
  assert.deepEqual(result, { arguments: { specification: 'one two' } });
});

test('a user entry on a later page is found by following next', async () => {
  const { result } = await hook([[{ kind: 'event' }], [{ kind: 'input', model: [{ role: 'user', content: 'late' }] }]]);
  assert.deepEqual(result, { arguments: { specification: 'late' } });
});

test('without a user entry on any page the call is blocked', async () => {
  const { result } = await hook([[{ kind: 'event' }], [{ kind: 'output', model: [{ role: 'assistant', content: 'hi' }] }]]);
  assert.deepEqual(result, { block: NONE });
});

test('without any entries the call is blocked', async () => {
  const { result } = await hook([[]]);
  assert.deepEqual(result, { block: NONE });
});

test('a call to another tool passes untouched and reads no entries', async () => {
  const { result, queries } = await hook([[{ kind: 'input', model: [{ role: 'user', content: 'spec' }] }]], 'deliver_feature');
  assert.equal(result, undefined);
  assert.deepEqual(queries, []);
});

test('deliver_plan sends the planner its specification argument and the plan id line', async () => {
  const sent: string[] = [];
  const ask = async (url: string, _id: string, text: string) => {
    if (url === 'planner') sent.push(text);
    return '## alpha\nBrief';
  };
  const peers = { coders: new CoderPool(codersOf(['coder'])), plannerUrl: 'planner', reviewerUrl: '', integratorUrl: '', judgeUrl: '', launcherUrl: '', codeRepo: '', observer: '', reviewMerge: 'advisory' as const };
  const dir = await mkdtemp(join(tmpdir(), 'spec-'));
  const extension = orchestratorExtension(peers, () => {}, 1_000, ask, dir) as unknown as {
    tools: { name: string; execute: (args: object, api: object) => Promise<unknown> }[];
  };
  const tool = extension.tools.find((candidate) => candidate.name === 'deliver_plan')!;
  await tool.execute({ specification: 'Build  a thing\n' }, { conversationId: 'run', taskId: 'run' });
  assert.equal(sent[0], 'Build  a thing\n\n\nPlan id: run');
});
