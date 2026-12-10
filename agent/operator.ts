// Usage: node agent/operator.ts <spec-file>
// Sends a specification to the orchestrator and prints its report. Runs as operator-0, whom the orchestrator accepts.
import { readFileSync } from 'node:fs';
import { connectAgent, isTask, newMessageId, textOf, waitForTask } from '@leocavalcante/pi-a2a/client';
import { sendMessage } from './coder.ts';
import { A2A_CONNECTION, required, useFactoryIdentity } from './service.ts';

const ORCHESTRATOR_URL = required('ORCHESTRATOR_URL');

const specFile = process.argv[2];
if (!specFile) throw new Error('usage: node agent/operator.ts <spec-file>');
useFactoryIdentity(required('POD_NAME'));
const client = await connectAgent(ORCHESTRATOR_URL, A2A_CONNECTION);
const response = await sendMessage(client, readFileSync(specFile, 'utf8'), newMessageId());
const result = isTask(response) ? await waitForTask(client, response.id) : response;
console.log(textOf(result));
