import assert from 'node:assert/strict';
import { test } from 'node:test';
import { conversationKey, resumable } from '../conversation.ts';

const about = (feature: string) => ({ parts: [{ text: `Feature: ${feature}\n\nbrief` }] });

test('two orchestrator messages for one feature share a conversation', () => {
  assert.equal(conversationKey('orchestrator-0', about('a')), conversationKey('orchestrator-0', about('a')));
});

test('an orchestrator message for another feature gets another conversation', () => {
  assert.notEqual(conversationKey('orchestrator-0', about('a')), conversationKey('orchestrator-0', about('b')));
});

test('a peer coder message never gets the orchestrator conversation of the same feature', () => {
  assert.notEqual(conversationKey('coder-1', about('a')), conversationKey('orchestrator-0', about('a')));
  assert.equal(resumable(conversationKey('coder-1', about('a'))), false);
});

test('an orchestrator message without a feature resumes nothing', () => {
  const first = conversationKey('orchestrator-0', { parts: [{ text: 'hello' }] });
  assert.equal(resumable(first), false);
  assert.notEqual(first, conversationKey('orchestrator-0', { parts: [{ text: 'hello' }] }));
});

test('the feature metadata names the feature when the text does not', () => {
  assert.equal(conversationKey('orchestrator-0', { metadata: { feature: 'a' } }), conversationKey('orchestrator-0', about('a')));
});
