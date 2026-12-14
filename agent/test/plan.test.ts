import assert from 'node:assert/strict';
import { test } from 'node:test';
import { completeSections, dependenciesOf, parseOutlineLine, parsePlan } from '../plan.ts';

test('parseOutlineLine refuses a dependency entry with trailing text or an empty entry', () => {
  assert.equal(parseOutlineLine('- beta — Depends on: alpha and gamma'), null);
  assert.equal(parseOutlineLine('- beta — Depends on: alpha (later)'), null);
  assert.equal(parseOutlineLine('- beta — Depends on: alpha,'), null);
  assert.equal(parseOutlineLine('- beta — Depends on: '), null);
});

test('parseOutlineLine accepts none, names and emphasised names', () => {
  assert.deepEqual(parseOutlineLine('- beta — Depends on: none'), { name: 'beta', dependsOn: [] });
  assert.deepEqual(parseOutlineLine('- beta — Depends on: `alpha`, gamma'), { name: 'beta', dependsOn: ['alpha', 'gamma'] });
  assert.deepEqual(parseOutlineLine('- beta — Depends on: **alpha**, _gamma_'), { name: 'beta', dependsOn: ['alpha', 'gamma'] });
});

test('dependenciesOf ignores an Objective sentence and reads none as empty', () => {
  assert.deepEqual(dependenciesOf('Objective: it depends on the cache.\nDepends on: none'), []);
  assert.deepEqual(dependenciesOf('Objective: it depends on the cache.'), []);
});

test('dependenciesOf keeps only the leading feature name of each entry', () => {
  assert.deepEqual(dependenciesOf('**Depends on:** bound-docker-calls (both edit launcher/docker.ts; ordered to avoid conflicts)'), ['bound-docker-calls']);
  assert.deepEqual(dependenciesOf('Depends on: a (reason), b'), ['a', 'b']);
  assert.deepEqual(dependenciesOf('Depends on: `a`, `b`'), ['a', 'b']);
  assert.deepEqual(dependenciesOf('Depends on: a - reason'), ['a']);
  assert.deepEqual(dependenciesOf('Depends on: a: reason'), ['a']);
  assert.deepEqual(dependenciesOf('**Depends on:** **None**'), []);
  assert.deepEqual(dependenciesOf('Depends on: a, , (x)'), ['a']);
});

test('dependenciesOf reads plain, bold and list forms', () => {
  assert.deepEqual(dependenciesOf('**Depends on:** a, b'), ['a', 'b']);
  assert.deepEqual(dependenciesOf('**Depends on**: a, b'), ['a', 'b']);
  assert.deepEqual(dependenciesOf('- Depends on: a, b'), ['a', 'b']);
  assert.deepEqual(dependenciesOf('* **Depends on:** a, b'), ['a', 'b']);
  assert.deepEqual(dependenciesOf('Depends on: `a`, `b`'), ['a', 'b']);
});

test('completeSections returns every section of the reply', () => {
  const full = '## a\nx\n\n## b\ny\n\n## c\nz\n';
  assert.deepEqual(completeSections(full).map(([name]) => name), ['a', 'b', 'c']);
});

const PLAN = [
  'Intro text that is ignored.',
  '',
  '## alpha',
  '',
  'Objective A.',
  '',
  '## beta  ',
  'Objective B.',
  '',
  '## Assumptions',
  '- one',
  '',
  '## Too large',
  '- big',
].join('\n');

test('parsePlan maps each feature to its trimmed brief and skips assumptions and too-large', () => {
  assert.deepEqual([...parsePlan(PLAN)], [['alpha', 'Objective A.'], ['beta', 'Objective B.']]);
});

test('parsePlan reads a plan without a too-large section the same way', () => {
  const without = PLAN.slice(0, PLAN.indexOf('## Too large'));
  assert.deepEqual([...parsePlan(without)], [['alpha', 'Objective A.'], ['beta', 'Objective B.']]);
});

test('parsePlan keeps a heading line inside a fenced code block in the brief', () => {
  const plan = '## alpha\nText\n```md\n## not a feature\n```\nAfter\n\n## Assumptions\nnone';
  const briefs = parsePlan(plan);
  assert.deepEqual([...briefs.keys()], ['alpha']);
  assert.equal(briefs.get('alpha'), 'Text\n```md\n## not a feature\n```\nAfter');
});

test('parsePlan of text without headings has no features', () => {
  assert.equal(parsePlan('nothing here').size, 0);
});
