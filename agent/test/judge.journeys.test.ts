import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { listJourneys, parseJourneyFeatures } from '../judge.ts';

function repoWith(journeys: Record<string, string | undefined>): string {
  const root = mkdtempSync(join(tmpdir(), 'journeys-'));
  for (const [name, features] of Object.entries(journeys)) {
    mkdirSync(join(root, 'e2e', name), { recursive: true });
    if (features !== undefined) writeFileSync(join(root, 'e2e', name, 'features.txt'), features);
  }
  return root;
}

const noSync = async () => {};

test('the first line of features.txt lists the features, trimmed', () => {
  assert.deepEqual(parseJourneyFeatures('Features: a,  b\nmore'), ['a', 'b']);
  assert.deepEqual(parseJourneyFeatures('Features: a\r\n'), ['a']);
});

test('a features.txt without a Features line, or with no names, is unreadable', () => {
  assert.equal(parseJourneyFeatures(''), undefined);
  assert.equal(parseJourneyFeatures('Features:  , \n'), undefined);
  assert.equal(parseJourneyFeatures('\nFeatures: a'), undefined);
  assert.equal(parseJourneyFeatures('features: a'), undefined);
});

test('a journey naming only known features is listed', async () => {
  const root = repoWith({ signup: 'Features: a, b\n' });
  const listing = await listJourneys('url', ['a', 'b', 'c'], noSync, root);
  assert.deepEqual(listing, { journeys: [{ name: 'signup', features: ['a', 'b'] }], refused: [] });
});

test('a journey naming an unknown feature is refused with the unknown names', async () => {
  const root = repoWith({ bad: 'Features: a, z\n' });
  const listing = await listJourneys('url', ['a', 'b'], noSync, root);
  assert.deepEqual(listing, { journeys: [], refused: [{ name: 'bad', unknown: ['z'] }] });
});

test('a journey with a missing or empty features.txt is refused with a reason', async () => {
  const root = repoWith({ empty: '', missing: undefined });
  const listing = await listJourneys('url', ['a'], noSync, root);
  assert.deepEqual(listing.journeys, []);
  assert.deepEqual(listing.refused.map((entry) => [entry.name, entry.unknown, typeof entry.reason]), [['empty', [], 'string'], ['missing', [], 'string']]);
});

test('a journey directory whose name could escape e2e is refused, never read', async () => {
  const root = repoWith({ 'Bad.Name': 'Features: a\n' });
  const listing = await listJourneys('url', ['a'], noSync, root);
  assert.deepEqual(listing.journeys, []);
  assert.equal(listing.refused[0].name, 'Bad.Name');
});

test('no e2e directory means no journeys', async () => {
  const root = mkdtempSync(join(tmpdir(), 'journeys-'));
  assert.deepEqual(await listJourneys('url', [], noSync, root), { journeys: [], refused: [] });
});
