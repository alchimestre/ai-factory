import { readFileSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { askModel } from './advisor.ts';
import { factoryModels, parseModelSpec } from './model.ts';
import { PLANNER } from './publish-brief.ts';
import { HTTP_BAD_REQUEST, HTTP_NOT_FOUND, HTTP_OK, logger, readJson, reply, requireCaller, required, serveCallers, PROMPT_DIR } from './service.ts';
import { AGENT_PORT } from './shared.ts';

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
  serveCallers(AGENT_PORT, required('CALLERS').split(','), (request, response) => handle(request, response, design),
    () => log('started', { port: AGENT_PORT, model: required('MODEL') }));
}

export const MAX_DESIGN_CHARACTERS = 20_000;
// How long the designer may take; the planner gives it this long and the plan assembler waits this long for its design system.
export const DESIGNER_TIMEOUT_MS = 600_000;
const CUT_NOTE = '\n\n[The design system was cut here: it exceeded the 20,000 character limit.]';

// The design as it is published: at most MAX_DESIGN_CHARACTERS, then a note when it was cut.
export function capDesign(text: string): string {
  return text.length > MAX_DESIGN_CHARACTERS ? text.slice(0, MAX_DESIGN_CHARACTERS) + CUT_NOTE : text;
}

const HEADINGS = ['Tokens', 'Layout', 'Components', 'Feedback', 'Accessibility'];
const TOKENS = ['--color-background', '--color-surface', '--color-border', '--color-text', '--color-text-muted', '--color-accent', '--color-accent-text', '--color-success', '--color-warning', '--color-danger'];
// Foreground, background, minimum ratio.
const PAIRS: [string, string, number][] = [
  ['--color-text', '--color-background', 4.5],
  ['--color-text', '--color-surface', 4.5],
  ['--color-text-muted', '--color-background', 4.5],
  ['--color-text-muted', '--color-surface', 4.5],
  ['--color-accent-text', '--color-accent', 4.5],
  ['--color-border', '--color-background', 3],
];
const HEX = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i;
const HEADING_LINE = /^ {0,3}#{1,6}\s+(.*)$/;
const DARK_MEDIA = /@media[^{]*prefers-color-scheme\s*:\s*dark[^{]*\{/;

// The text between the brace that opens at `open` and its matching close.
function braceBody(text: string, open: number): string {
  let depth = 0;
  for (let index = open; index < text.length; index++) {
    if (text[index] === '{') depth++;
    else if (text[index] === '}' && --depth === 0) return text.slice(open + 1, index);
  }
  return text.slice(open + 1);
}

function declarations(block: string): Map<string, string> {
  const found = new Map<string, string>();
  for (const match of block.matchAll(/(--[\w-]+)\s*:\s*([^;}]*)/g)) found.set(match[1], match[2].trim());
  return found;
}

function luminance(hex: string): number {
  const digits = hex.length === 4 ? [...hex.slice(1)].map((digit) => digit + digit).join('') : hex.slice(1);
  const [red, green, blue] = [0, 2, 4].map((start) => {
    const channel = parseInt(digits.slice(start, start + 2), 16) / 255;
    return channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * red + 0.7152 * green + 0.0722 * blue;
}

function contrast(first: string, second: string): number {
  const [one, two] = [luminance(first), luminance(second)];
  return (Math.max(one, two) + 0.05) / (Math.min(one, two) + 0.05);
}

function contrastReasons(colours: Map<string, string>, prefix: string): string[] {
  const reasons: string[] = [];
  for (const [foreground, background, minimum] of PAIRS) {
    const [front, back] = [colours.get(foreground), colours.get(background)];
    if (front === undefined || back === undefined) continue;
    const ratio = contrast(front, back);
    if (ratio < minimum) reasons.push(`${prefix}${foreground} on ${background} is ${ratio.toFixed(2)}:1, needs ${minimum}:1`);
  }
  return reasons;
}

// The reasons a design fails its structure and contrast checks; empty when it passes.
export function checkDesign(markdown: string): string[] {
  const reasons: string[] = [];
  if (!HEADING_LINE.test(markdown.trimStart().split('\n', 1)[0])) reasons.push('design must start with a heading');
  // Headings, outside code fences.
  const found: string[] = [];
  let fenced = false;
  for (const line of markdown.split('\n')) {
    if (/^\s*(```|~~~)/.test(line)) fenced = !fenced;
    else if (!fenced) {
      const match = HEADING_LINE.exec(line);
      if (match) found.push(match[1].replace(/^[^a-z]+/i, '').toLowerCase());
    }
  }
  const positions = HEADINGS.map((name) => found.findIndex((heading) => heading.startsWith(name.toLowerCase())));
  HEADINGS.forEach((name, index) => { if (positions[index] < 0) reasons.push(`missing heading ${name}`); });
  const present = HEADINGS.filter((_, index) => positions[index] >= 0);
  for (let index = 1; index < present.length; index++) {
    const [earlier, later] = [present[index - 1], present[index]];
    if (positions[HEADINGS.indexOf(later)] < positions[HEADINGS.indexOf(earlier)]) reasons.push(`headings out of order: ${later} before ${earlier}`);
  }
  // The dark block is taken out before the :root blocks are counted.
  const darkStart = DARK_MEDIA.exec(markdown);
  const darkBody = darkStart ? braceBody(markdown, darkStart.index + darkStart[0].length - 1) : undefined;
  const light = darkStart && darkBody !== undefined
    ? markdown.slice(0, darkStart.index) + markdown.slice(darkStart.index + darkStart[0].length + darkBody.length + 1)
    : markdown;
  const roots = [...light.matchAll(/:root\s*\{/g)];
  if (roots.length !== 1) reasons.push(`expected one :root block, found ${roots.length}`);
  const colours = new Map<string, string>();
  const lightTokens = roots.length > 0 ? declarations(braceBody(light, roots[0].index + roots[0][0].length - 1)) : new Map<string, string>();
  for (const token of TOKENS) {
    const value = lightTokens.get(token);
    if (value === undefined || !HEX.test(value)) reasons.push(`${token} missing or not a hex value`);
    else colours.set(token, value);
  }
  reasons.push(...contrastReasons(colours, ''));
  if (darkBody !== undefined) {
    const dark = new Map(colours);
    const overrides = declarations(darkBody);
    for (const token of TOKENS) {
      const value = overrides.get(token);
      if (value === undefined) continue;
      if (HEX.test(value)) dark.set(token, value);
      else reasons.push(`dark: ${token} is not a hex value`);
    }
    reasons.push(...contrastReasons(dark, 'dark: '));
  }
  return reasons;
}

export async function handle(request: IncomingMessage, response: ServerResponse, design: Design): Promise<void> {
  const caller = requireCaller(request, response, PLANNER);
  if (caller === undefined) return;
  if (request.method !== 'POST' || request.url !== '/designs') return reply(response, HTTP_NOT_FOUND, { error: 'POST /designs only' });
  const { specification } = await readJson<{ specification: unknown }>(request);
  if (typeof specification !== 'string' || !specification.trim()) {
    return reply(response, HTTP_BAD_REQUEST, { error: 'needs a non-empty specification string' });
  }
  const ask = (text: string) => design(text).catch((error: unknown) => ({ error: String(error) }));
  let answer = await ask(specification);
  // The model's error text goes to the log only.
  log('design', { caller, ...('error' in answer ? answer : {}) });
  if ('error' in answer) return reply(response, HTTP_BAD_GATEWAY, { error: 'design generation failed' });
  let reasons = checkDesign(answer.text);
  if (reasons.length > 0) {
    log('design failed its checks', { caller, reasons });
    answer = await ask(`${specification}\n\nThe previous design failed these checks:\n${reasons.join('\n')}`);
    log('design retry', { caller, ...('error' in answer ? answer : {}) });
    if ('error' in answer) return reply(response, HTTP_BAD_GATEWAY, { error: 'design generation failed' });
    reasons = checkDesign(answer.text);
    if (reasons.length > 0) return reply(response, HTTP_BAD_GATEWAY, { error: `design failed its checks: ${reasons.join('; ')}` });
  }
  reply(response, HTTP_OK, { design: capDesign(answer.text) });
}
