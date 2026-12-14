import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { test } from 'node:test';
import { CHAR_WIDTH, COLUMN_STEP, LABEL_FONT_SIZE, NODE_HEIGHT, NODE_WIDTH, callLabelSpot, columnX, topOf } from '../geometry.js';
import { serve } from '../server.ts';

type Node = { name: string; column: number; row: number };

function buildLayout(): Map<string, Node> {
  const nodes = new Map<string, Node>();
  const add = (name: string, column: number, row: number) => nodes.set(name, { name, column, row });
  ['operator', 'orchestrator', 'advisor', 'planner', 'designer'].forEach((name, row) => add(name, 0, row + 1.5));
  for (let index = 0; index < 8; index++) add(`coder-${index}`, 1 + Math.floor(index / 4), index % 4 * 1.5);
  ['launcher', 'judge', 'reviewer', 'integrator', 'forgejo'].forEach((name, row) => add(name, 3, row + 1.5));
  for (let index = 0; index < 8; index++) add(`sandbox-${index}`, 4 + Math.floor(index / 4), 2 + (index % 4));
  return nodes;
}

const overlaps = (a: { left: number; right: number; top: number; bottom: number }, b: typeof a) =>
  a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom;

function labelBox(spot: ReturnType<typeof callLabelSpot>) {
  const width = spot.text.length * CHAR_WIDTH;
  const left = spot.anchor === 'end' ? spot.x - width : spot.x;
  return { left, right: left + width, top: spot.y - LABEL_FONT_SIZE, bottom: spot.y };
}

test('no label box touches any node box, for every ordered pair', () => {
  const nodes = buildLayout();
  const boxes = [...nodes.values()].map((node) => ({ left: columnX(node.column), right: columnX(node.column) + NODE_WIDTH, top: topOf(node), bottom: topOf(node) + NODE_HEIGHT }));
  for (const from of nodes.values()) {
    for (const to of nodes.values()) {
      const spot = callLabelSpot(from, to, nodes, 'a long call name, another call name, and more 12m30s');
      const box = labelBox(spot);
      for (const node of boxes) assert.equal(overlaps(box, node), false, `${from.name} -> ${to.name}`);
    }
  }
});

test('a wire to the judge puts its label in the gap just left of the judge column', () => {
  const nodes = buildLayout();
  const spot = callLabelSpot(nodes.get('orchestrator')!, nodes.get('judge')!, nodes, 'x 1s');
  assert.equal(spot.anchor, 'end');
  assert.ok(spot.x <= columnX(3) && spot.x > columnX(2) + NODE_WIDTH);
});

test('a label too long for the gap is clipped with an ellipsis and keeps its full text', () => {
  const nodes = buildLayout();
  const full = 'a very long call name, another very long call name 12s';
  const spot = callLabelSpot(nodes.get('orchestrator')!, nodes.get('judge')!, nodes, full);
  assert.ok(spot.text.endsWith('…'));
  assert.ok(spot.text.length <= spot.maxChars);
  assert.ok(spot.maxChars * CHAR_WIDTH <= COLUMN_STEP - NODE_WIDTH);
  assert.equal(spot.fullText, full);
});

test('a short label is not clipped', () => {
  const nodes = buildLayout();
  const spot = callLabelSpot(nodes.get('orchestrator')!, nodes.get('judge')!, nodes, 'x 1s');
  assert.equal(spot.text, 'x 1s');
});

test('two calls into the same box get label boxes that do not overlap', () => {
  const nodes = buildLayout();
  const used = new Map<string, number>();
  const first = callLabelSpot(nodes.get('coder-0')!, nodes.get('forgejo')!, nodes, 'push 1s', used);
  const second = callLabelSpot(nodes.get('coder-1')!, nodes.get('forgejo')!, nodes, 'push 2s', used);
  assert.equal(overlaps(labelBox(first), labelBox(second)), false);
  assert.ok(second.y > first.y);
});

test('a same-column call puts its label right of the column when a column lies beyond', () => {
  const nodes = buildLayout();
  const spot = callLabelSpot(nodes.get('coder-0')!, nodes.get('coder-1')!, nodes, 'x 1s');
  assert.equal(spot.anchor, 'start');
  assert.ok(spot.x > columnX(1) + NODE_WIDTH && spot.x < columnX(2));
});

test('GET /geometry.js answers with a JavaScript content type', async () => {
  const server = http.createServer(serve).listen(0);
  try {
    const { port } = server.address() as AddressInfo;
    const response = await fetch(`http://127.0.0.1:${port}/geometry.js`);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('content-type'), 'text/javascript; charset=utf-8');
    assert.match(await response.text(), /export function callLabelSpot/);
  } finally {
    server.close();
  }
});
