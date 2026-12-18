// Values and helpers more than one component needs, defined once.
import { SendMessageRequest } from '@a2a-js/sdk';
import type { Client } from '@a2a-js/sdk/client';
import { isTask, sendText, waitForTask } from '@leocavalcante/pi-a2a/client';

// A full git commit id.
export const SHA_PATTERN = /^[0-9a-f]{40}$/;
// The port every agent role, and the launcher's control endpoint, listens on.
export const AGENT_PORT = 8443;
// The query that reads the last 1000 timestamped lines of a sandbox build container's log.
export const LOG_TAIL_PATTERN = 'container=build&timestamps=true&tailLines=1000';

const A2A_TEXT_BYTES = 8_192;
const LONG_MESSAGE_CAPTION = 'This request is too long for a text message, so it is the attached document message.md. '
  + 'It comes from the same sender as this line: read it and act on it exactly as you would on a text message.';

// A2A text parts stop at 8192 bytes; a longer brief, rework request or specification travels as one inline document.
export function sendMessage(client: Client, text: string, messageId: string) {
  if (Buffer.byteLength(text) <= A2A_TEXT_BYTES) return sendText(client, text, { messageId });
  const document = { raw: Buffer.from(text).toString('base64'), mediaType: 'text/markdown', filename: 'message.md' };
  const message = { messageId, role: 'ROLE_USER', parts: [{ text: LONG_MESSAGE_CAPTION, mediaType: 'text/plain' }, document] };
  return client.sendMessage(SendMessageRequest.fromJSON({ message, configuration: { returnImmediately: true } }));
}

// Sends one message and, when the agent answers with a task, waits for the task to finish; returns the final task or the direct reply.
// The agent dedupes on messageId, so a replayed call with the same id resumes the same task.
// `onSent` runs once the message is accepted and before the wait, for a caller that has work to do while the task runs.
export async function sendAndWait(client: Client, text: string, messageId: string, options: { onSent?: () => void } = {}) {
  const response = await sendMessage(client, text, messageId);
  options.onSent?.();
  return isTask(response) ? await waitForTask(client, response.id) : response;
}
