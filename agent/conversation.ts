import { randomUUID } from 'node:crypto';
import { FEATURE_PATTERN } from './coder.ts';

export interface IncomingMessage {
  parts?: { text?: string }[];
  metadata?: { feature?: unknown };
}

const FEATURE_LINE = /^Feature: (\S+)/;

// The feature a message is about: its `feature` metadata, else the "Feature: <name>" first line the orchestrator and peers write.
export function featureOf(message?: IncomingMessage): string | undefined {
  const named = message?.metadata?.feature;
  if (typeof named === 'string' && FEATURE_PATTERN.test(named)) return named;
  const text = message?.parts?.find((part) => typeof part.text === 'string')?.text ?? '';
  const feature = FEATURE_LINE.exec(text)?.[1];
  return feature && FEATURE_PATTERN.test(feature) ? feature : undefined;
}

// Orchestrator messages about one feature share a key; everything else gets a key no orchestrator message shares.
export function conversationKey(caller: string, message?: IncomingMessage): string {
  const feature = featureOf(message);
  if (/^orchestrator-\d+$/.test(caller)) return feature ? `orchestrator:${feature}` : `unscoped:${randomUUID()}`;
  return `peer:${caller}:${feature ?? randomUUID()}`;
}

// The part of a pi-durable Conversation (or hook API) that firstUserText reads.
export type EntriesApi = { entries(query: object, limit: number, cursor: unknown, context: unknown): Promise<{ readonly items: readonly { readonly model?: readonly { role: string; content: unknown }[] }[]; readonly next?: unknown }> };
const ENTRIES_PAGE = 50;

// The text of the first user message among a run's entries, read through the pi-durable entries API; undefined when there is none.
export async function firstUserText(api: EntriesApi, context: unknown): Promise<string | undefined> {
  let cursor: unknown;
  do {
    const page = await api.entries({ order: 'ascending' }, ENTRIES_PAGE, cursor, context);
    for (const entry of page.items) {
      const user = entry.model?.find((message) => message.role === 'user');
      if (!user) continue;
      if (typeof user.content === 'string') return user.content;
      return (user.content as { type: string; text?: string }[]).filter((part) => part.type === 'text').map((part) => part.text).join('');
    }
    cursor = page.next;
  } while (cursor !== undefined);
  return undefined;
}

export function resumable(key: string): boolean {
  return key.startsWith('orchestrator:');
}
