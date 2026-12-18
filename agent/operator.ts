// Usage: node agent/operator.ts <spec-file>
// Sends a specification to the orchestrator and prints its report. Runs as operator-0, whom the orchestrator accepts.
// While the task runs and stdin is a terminal, the judge's unsure verdicts and disputed review findings are put to the person, one line of stdin each.
import { readFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { connectAgent, newMessageId, textOf } from '@leocavalcante/pi-a2a/client';
import { answerQuestions } from './operator-questions.ts';
import { A2A_CONNECTION, required, useFactoryIdentity } from './service.ts';
import { sendAndWait } from './shared.ts';

const ORCHESTRATOR_URL = required('ORCHESTRATOR_URL');

const specFile = process.argv[2];
if (!specFile) throw new Error('usage: node agent/operator.ts <spec-file>');
useFactoryIdentity(required('POD_NAME'));
const client = await connectAgent(ORCHESTRATOR_URL, A2A_CONNECTION);

const stop = new AbortController();
let polling: Promise<void> | undefined;
// Questions are put to the person once the specification is accepted, while the task runs.
function startPolling(): void {
  if (process.stdin.isTTY !== true) return;
  const input = createInterface({ input: process.stdin, output: process.stdout });
  const ask = (prompt: string, signal: AbortSignal) => new Promise<string | undefined>((resolve) => {
    input.question(prompt, { signal }, resolve);
    input.once('close', () => resolve(undefined));
    signal.addEventListener('abort', () => resolve(undefined), { once: true });
  });
  polling = answerQuestions({ baseUrl: ORCHESTRATOR_URL, signal: stop.signal, ask }).finally(() => input.close());
}
let result;
try {
  result = await sendAndWait(client, readFileSync(specFile, 'utf8'), newMessageId(), { onSent: startPolling });
} finally {
  stop.abort();
  await polling;
}
console.log(textOf(result as Parameters<typeof textOf>[0]));
