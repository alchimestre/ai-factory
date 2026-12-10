import { randomUUID } from 'node:crypto';

export interface IncomingMessage {
  parts?: { text?: string }[];
  metadata?: { feature?: unknown };
}

const FEATURE_NAME = /^[a-z0-9-]+$/;
const FEATURE_LINE = /^Feature: (\S+)/;

// The feature a message is about: its `feature` metadata, else the "Feature: <name>" first line the orchestrator and peers write.
export function featureOf(message?: IncomingMessage): string | undefined {
  const named = message?.metadata?.feature;
  if (typeof named === 'string' && FEATURE_NAME.test(named)) return named;
  const text = message?.parts?.find((part) => typeof part.text === 'string')?.text ?? '';
  const feature = FEATURE_LINE.exec(text)?.[1];
  return feature && FEATURE_NAME.test(feature) ? feature : undefined;
}

// Orchestrator messages about one feature share a key; everything else gets a key no orchestrator message shares.
export function conversationKey(caller: string, message?: IncomingMessage): string {
  const feature = featureOf(message);
  if (/^orchestrator-\d+$/.test(caller)) return feature ? `orchestrator:${feature}` : `unscoped:${randomUUID()}`;
  return `peer:${caller}:${feature ?? randomUUID()}`;
}

export function resumable(key: string): boolean {
  return key.startsWith('orchestrator:');
}
