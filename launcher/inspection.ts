// What both launchers share for POST /sandboxes/<id>/inspections: the request check, the script the headless browser runs, and its answer.
import type { Readable } from 'node:stream';
import { HTTP_BAD_GATEWAY, HTTP_GATEWAY_TIMEOUT } from '../agent/service.ts';

export const DEFAULT_BROWSER_IMAGE = 'mcr.microsoft.com/playwright:v1.57.0-noble';
// The budget of page loads, screenshots and the axe run; it starts once the packages are installed.
export const INSPECTION_DEADLINE_MS = 60_000;
// The setup step (npm install) has its own allowance, outside the inspection budget.
export const INSTALL_DEADLINE_MS = 120_000;
// The most a browser run takes: the install, then the inspection.
export const TOTAL_DEADLINE_MS = INSTALL_DEADLINE_MS + INSPECTION_DEADLINE_MS;
const MAX_PATHS = 5;
// A page load answering this status or more is not a page the app serves; the inspection skips it.
const FIRST_ERROR_STATUS = 400;
export const MAX_OUTPUT_BYTES = 10 * 1024 * 1024;
const AXE_CORE_VERSION = '4.10.2';
const FALLBACK_PLAYWRIGHT_VERSION = '1.57.0';
// The script's exit code and message when the inspection budget runs out.
export const BUDGET_EXIT_CODE = 124;
export const BUDGET_MESSAGE = 'inspection budget exceeded';

// Raised by a runner whose browser ran past the deadline.
export class InspectionTimeout extends Error {}

// Raised when the browser's output or pod log passes MAX_OUTPUT_BYTES.
export class OutputTooLarge extends Error {
  constructor() {
    super(`the browser output exceeded the ${MAX_OUTPUT_BYTES} byte cap`);
  }
}

// A failure with the HTTP status the launcher answers.
export class InspectionError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

// The HTTP status an inspection failure is answered with: a timeout is 504, an oversize result 502; any other error has none.
export function inspectionStatus(error: unknown): number | undefined {
  if (error instanceof InspectionTimeout) return HTTP_GATEWAY_TIMEOUT;
  if (error instanceof OutputTooLarge) return HTTP_BAD_GATEWAY;
  return undefined;
}

// The paths to inspect, or the reason the body is refused.
export function parsePaths(body: { paths?: unknown }): string[] | string {
  if (body.paths === undefined) return ['/'];
  if (!Array.isArray(body.paths)) return 'paths must be an array';
  if (body.paths.length > MAX_PATHS) return `at most ${MAX_PATHS} paths`;
  if (!body.paths.every((path) => typeof path === 'string' && path.startsWith('/'))) return 'every path must be a string starting with /';
  return body.paths as string[];
}

// Reads a stream as text, stopping and rejecting as soon as it passes `max` bytes.
export function readCapped(stream: Readable, max = MAX_OUTPUT_BYTES): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    stream.on('data', (chunk: Buffer | string) => {
      const buffer = typeof chunk === 'string' ? Buffer.from(chunk) : chunk;
      size += buffer.length;
      if (size > max) {
        chunks.length = 0;
        stream.destroy();
        return reject(new OutputTooLarge());
      }
      chunks.push(buffer);
    });
    stream.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    stream.on('error', reject);
  });
}

// Runs inside the browser image, in /tmp: the image carries the browsers, not the playwright or axe-core packages.
// Its timer starts when the script does, which is after the install step.
export const SCRIPT = `
const { chromium } = require('playwright');
const { readFileSync } = require('node:fs');
// Unref'd: a referenced timer keeps node alive after the output, so every inspection would end as over budget.
setTimeout(() => {
  console.error('${BUDGET_MESSAGE}');
  process.exit(${BUDGET_EXIT_CODE});
}, ${INSPECTION_DEADLINE_MS}).unref();
const axeSource = readFileSync(require.resolve('axe-core/axe.min.js'), 'utf8');
(async () => {
  const browser = await chromium.launch({ args: ['--no-sandbox'] });
  try {
    const page = await (await browser.newContext({ viewport: { width: 1280, height: 800 } })).newPage();
    const inspections = [];
    for (const path of JSON.parse(process.env.INSPECT_PATHS)) {
      const response = await page.goto(process.env.INSPECT_URL + path, { waitUntil: 'load' });
      if (response && response.status() >= ${FIRST_ERROR_STATUS}) {
        console.error('skipped ' + path + ': the app answered ' + response.status());
        continue;
      }
      const png = await page.screenshot({ fullPage: true, type: 'png' });
      await page.evaluate(axeSource);
      const result = await page.evaluate(() => axe.run());
      const violations = result.violations.map((v) => ({ id: v.id, impact: v.impact ?? null, help: v.help, nodes: v.nodes.length }));
      inspections.push({ path, screenshot: png.toString('base64'), violations });
    }
    process.stdout.write('\\n' + JSON.stringify({ inspections }) + '\\n');
  } finally {
    await browser.close();
  }
})().catch((error) => {
  console.error(error && error.stack ? error.stack : String(error));
  process.exit(1);
});
`;

// The npm cache of a browser container: under /tmp, because the sandbox's build cache path is not mounted there.
export const NPM_CACHE = '/tmp/npm-cache';

export function browserEnv(url: string, paths: string[]): Record<string, string> {
  return { INSPECT_URL: url, INSPECT_PATHS: JSON.stringify(paths), INSPECT_SCRIPT: SCRIPT, npm_config_cache: NPM_CACHE };
}

// The playwright package must match the browsers in the image, whose tag names the version. Every package is installed at an exact version.
export function browserCommand(image: string): string {
  const version = /:v(\d+\.\d+\.\d+)/.exec(image)?.[1] ?? FALLBACK_PLAYWRIGHT_VERSION;
  return `cd /tmp && npm install --no-save --no-audit --no-fund playwright@${version} axe-core@${AXE_CORE_VERSION} >&2 && printf '%s' "$INSPECT_SCRIPT" > inspect.js && node inspect.js`;
}

// The browser's output as the 200 body: the last line starting with {"inspections":; npm and warning lines around it are ignored.
export function parseInspections(output: string): { inspections: unknown[] } {
  const line = output.split('\n').findLast((candidate) => candidate.startsWith('{"inspections":'));
  if (line === undefined) throw new Error('the browser returned no inspections');
  const parsed = JSON.parse(line) as { inspections?: unknown };
  if (!Array.isArray(parsed.inspections)) throw new Error('the browser returned no inspections');
  return { inspections: parsed.inspections };
}
