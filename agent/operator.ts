// Usage: node agent/operator.ts <spec-file>
// Sends a specification to the orchestrator and prints its report. Runs in the operator pod, whose certificate the orchestrator accepts.
import { readFileSync } from 'node:fs';
import { connectAgent, isTask, newMessageId, textOf, waitForTask } from '@leocavalcante/pi-a2a/client';
import { sendMessage } from './coder.ts';
import { TLS_DIR } from './service.ts';
import { Agent, setGlobalDispatcher } from 'undici';

const ORCHESTRATOR_URL = process.env.ORCHESTRATOR_URL ?? '';
if (!ORCHESTRATOR_URL) throw new Error('ORCHESTRATOR_URL is not set');

const specFile = process.argv[2];
if (!specFile) throw new Error('usage: node agent/operator.ts <spec-file>');
setGlobalDispatcher(new Agent({
  connect: { cert: readFileSync(`${TLS_DIR}/tls.crt`), key: readFileSync(`${TLS_DIR}/tls.key`), ca: readFileSync(`${TLS_DIR}/ca.crt`) },
}));
const client = await connectAgent(ORCHESTRATOR_URL);
const response = await sendMessage(client, readFileSync(specFile, 'utf8'), newMessageId());
const result = isTask(response) ? await waitForTask(client, response.id) : response;
console.log(textOf(result));
