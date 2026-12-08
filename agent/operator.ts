// Usage: node agent/operator.ts <spec-file>
// Sends a specification to the orchestrator and prints its report. Runs in the operator pod, whose certificate the orchestrator accepts.
import { readFileSync } from 'node:fs';
import { connectAgent, isTask, newMessageId, sendText, textOf, waitForTask } from '@leocavalcante/pi-a2a/client';
import { Agent, setGlobalDispatcher } from 'undici';

const TLS_DIR = '/tls';
const ORCHESTRATOR_URL = process.env.ORCHESTRATOR_URL ?? '';
if (!ORCHESTRATOR_URL) throw new Error('ORCHESTRATOR_URL is not set');

const specFile = process.argv[2];
if (!specFile) throw new Error('usage: node agent/operator.ts <spec-file>');
setGlobalDispatcher(new Agent({
  connect: { cert: readFileSync(`${TLS_DIR}/tls.crt`), key: readFileSync(`${TLS_DIR}/tls.key`), ca: readFileSync(`${TLS_DIR}/ca.crt`) },
}));
const client = await connectAgent(ORCHESTRATOR_URL);
const response = await sendText(client, readFileSync(specFile, 'utf8'), { messageId: newMessageId() });
const result = isTask(response) ? await waitForTask(client, response.id) : response;
console.log(textOf(result));
