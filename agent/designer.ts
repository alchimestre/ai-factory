import { readFileSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { askModel } from './advisor.ts';
import { factoryModels, parseModelSpec } from './model.ts';
import { PLANNER } from './publish-brief.ts';
import { HTTP_BAD_REQUEST, HTTP_NOT_FOUND, HTTP_OK, logger, readJson, reply, requireCaller, required, serveCallers, PROMPT_DIR } from './service.ts';

const PORT = 8443;
const HTTP_BAD_GATEWAY = 502;

// One model call: the designer prompt and the specification in, the design system or an error out.
export type Design = (specification: string) => Promise<{ text: string } | { error: string }>;

const log = logger('designer');

if (import.meta.main) main();

function main(): void {
  const spec = parseModelSpec(required('MODEL'));
  const instructions = readFileSync(`${PROMPT_DIR}/designer.md`, 'utf8');
  const models = factoryModels();
  const design: Design = (specification) => askModel(models, spec, instructions, specification, 'designer');
  serveCallers(PORT, required('CALLERS').split(','), (request, response) => handle(request, response, design),
    () => log('started', { port: PORT, model: required('MODEL') }));
}

export const MAX_DESIGN_CHARACTERS = 20_000;
// How long the designer may take; the planner gives it this long and the plan assembler waits this long for its design system.
export const DESIGNER_TIMEOUT_MS = 600_000;
const CUT_NOTE = '\n\n[The design system was cut here: it exceeded the 20,000 character limit.]';

// The design as it is published: at most MAX_DESIGN_CHARACTERS, then a note when it was cut.
export function capDesign(text: string): string {
  return text.length > MAX_DESIGN_CHARACTERS ? text.slice(0, MAX_DESIGN_CHARACTERS) + CUT_NOTE : text;
}

export async function handle(request: IncomingMessage, response: ServerResponse, design: Design): Promise<void> {
  const caller = requireCaller(request, response, PLANNER);
  if (caller === undefined) return;
  if (request.method !== 'POST' || request.url !== '/designs') return reply(response, HTTP_NOT_FOUND, { error: 'POST /designs only' });
  const { specification } = await readJson<{ specification: unknown }>(request);
  if (typeof specification !== 'string' || !specification.trim()) {
    return reply(response, HTTP_BAD_REQUEST, { error: 'needs a non-empty specification string' });
  }
  const answer = await design(specification).catch((error: unknown) => ({ error: String(error) }));
  // The model's error text goes to the log only.
  log('design', { caller, ...('error' in answer ? answer : {}) });
  if ('error' in answer) return reply(response, HTTP_BAD_GATEWAY, { error: 'design generation failed' });
  reply(response, HTTP_OK, { design: capDesign(answer.text) });
}
