import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, test } from 'node:test';
import { AgentCard } from '@a2a-js/sdk';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { createRegistry, Harness } from '@earendil-works/pi-durable';
import { openNodeSqliteStorage } from '@earendil-works/pi-durable/storage/sqlite/node';
import { connectAgent, isTask, newMessageId } from '@leocavalcante/pi-a2a/client';
import { createDurableA2A } from '@leocavalcante/pi-a2a/durable';
import { a2aHttpHandler } from '@leocavalcante/pi-a2a/server';
import { sendMessage } from '../shared.ts';
import { factoryModels } from '../model.ts';

const ADMISSION_DEADLINE_MS = 10_000;
const agent = { model: { provider: 'anthropic', modelId: 'claude-sonnet-5-5' }, instructions: 'Answer briefly.', maxTurns: 1 };
const server = createServer();
const storage = await openNodeSqliteStorage(':memory:');
const harness = await Harness.open(storage, { models: factoryModels(), registry: createRegistry() }, BACKGROUND_CONTEXT);
const root = await harness.root(BACKGROUND_CONTEXT, { agent });

after(async () => {
  server.closeAllConnections();
  server.close();
  await harness.close(BACKGROUND_CONTEXT);
});

// The installed pi-a2a and pi-durable must agree on the call that admits a message: a mismatch parks every send forever.
test('an A2A message sent to a durable agent is admitted as a task', async () => {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const card = () => AgentCard.fromJSON({
    name: 'agent-0',
    description: 'test agent',
    version: '1.0.0',
    supportedInterfaces: [{ url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/a2a`, protocolBinding: 'JSONRPC', protocolVersion: '1.0' }],
    capabilities: { streaming: true },
    defaultInputModes: ['text/plain'],
    defaultOutputModes: ['text/plain'],
    skills: [{ id: 'agent', name: 'agent', description: 'test', tags: ['test'] }],
  });
  const conversation = async (_identity: unknown, request: { reason: string }) => (request.reason === 'adopt'
    ? root
    : harness.createConversation({ ownership: { kind: 'ownerless' }, agent }, BACKGROUND_CONTEXT));
  const handler = a2aHttpHandler(createDurableA2A({ harness, card: card(), conversation, documents: true }), { authenticate: () => 'operator-0' });
  server.on('request', (request, response) => void handler(request, response));
  const client = await connectAgent(`http://127.0.0.1:${(server.address() as AddressInfo).port}`, { allowHttpLoopback: true });
  const response = await Promise.race([
    sendMessage(client, 'hello', newMessageId()),
    new Promise<never>((_, reject) => setTimeout(() => reject(new Error('message was never admitted')), ADMISSION_DEADLINE_MS).unref()),
  ]);
  assert.ok(isTask(response));
});
