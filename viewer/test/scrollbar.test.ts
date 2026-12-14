import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFileSync } from 'node:fs';

const html = readFileSync(new URL('../index.html', import.meta.url), 'utf8');

test('scrollable elements get a thin standard scrollbar', () => {
  assert.match(html, /scrollbar-width: thin/);
  assert.match(html, /scrollbar-color: var\(--faint\) transparent/);
});

test('the webkit scrollbar is 6px or less with a transparent track', () => {
  const width = html.match(/::-webkit-scrollbar\s*\{[^}]*width: (\d+)px/);
  assert.ok(width && Number(width[1]) <= 6);
  assert.match(html, /::-webkit-scrollbar-track\s*\{ background: transparent;/);
});

test('the thumb turns live on hover', () => {
  assert.match(html, /::-webkit-scrollbar-thumb:hover\s*\{ background: var\(--live\)/);
});

test('the features list pads its right side for the scrollbar', () => {
  const rule = html.match(/\.features ol \{[^}]*\}/);
  assert.ok(rule);
  const pad = rule[0].match(/padding-right: (\d+)px/);
  assert.ok(pad && Number(pad[1]) >= 6);
});
