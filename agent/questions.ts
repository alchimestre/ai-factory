import { randomBytes } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { BadRequest, callerName, HTTP_FORBIDDEN, HTTP_NOT_FOUND, HTTP_OK, readJson, reply } from './service.ts';

const HTTP_UNAUTHORIZED = 401;
const OPERATOR = /^operator-\d+$/;
const MAX_OPEN_QUESTIONS = 50;
const MAX_NOTE_CHARS = 2000;
const MAX_ANSWER_BODY_BYTES = 64 * 1024;
const DEFAULT_HUMAN_TIMEOUT_SECONDS = 0;
// The largest delay setTimeout honours; a larger one fires at once.
const MAX_TIMER_MS = 2_147_483_647;

// A judge question lists the scenarios the judge could not decide; a review question lists the disputed CRITICAL findings.
export type Question = { id: string; asked: string; feature: string; commit: string }
  & ({ kind: 'judge'; scenarios: string[] } | { kind: 'review'; findings: string[] });
export type About = { feature: string; commit: string } & ({ scenarios: string[] } | { findings: string[] });
export type PersonAnswer = { verdict: 'pass' | 'fail'; note?: string };
type Open = { question: Question; settle: (answer: PersonAnswer | undefined) => void; restart: () => void; listed: boolean };

// Open questions, in the order they were asked; questions live in memory only.
const open = new Map<string, Open>();

// HUMAN_TIMEOUT_SECONDS in milliseconds: 0 means do not wait; a missing or invalid value means the default (0).
export function humanTimeoutMs(value: string | undefined = process.env.HUMAN_TIMEOUT_SECONDS): number {
  const seconds = value === undefined || value.trim() === '' ? NaN : Number(value);
  return (Number.isFinite(seconds) && seconds >= 0 ? seconds : DEFAULT_HUMAN_TIMEOUT_SECONDS) * 1000;
}

// Opens a question and waits for the person's answer. Resolves undefined at once when the timeout is 0 or 50 questions are
// open, and when the timeout passes unanswered, closing the question.
export function askPerson(about: About, timeoutMs: number): Promise<PersonAnswer | undefined> {
  if (timeoutMs <= 0 || open.size >= MAX_OPEN_QUESTIONS) return Promise.resolve(undefined);
  const id = randomBytes(8).toString('hex');
  return new Promise((resolve) => {
    const start = () => setTimeout(() => settle(undefined), Math.min(timeoutMs, MAX_TIMER_MS));
    let timer = start();
    const restart = () => {
      clearTimeout(timer);
      timer = start();
    };
    const settle = (answer: PersonAnswer | undefined) => {
      clearTimeout(timer);
      open.delete(id);
      resolve(answer);
    };
    const { feature, commit } = about;
    const asked = new Date().toISOString();
    const question: Question = 'findings' in about
      ? { id, kind: 'review', feature, commit, findings: [...about.findings], asked }
      : { id, kind: 'judge', feature, commit, scenarios: [...about.scenarios], asked };
    open.set(id, { question, settle, restart, listed: false });
  });
}

// GET /questions and POST /questions/<id>, for the operator only. False when the request is not one of these routes.
export async function questionsRoute(request: IncomingMessage, response: ServerResponse): Promise<boolean> {
  const match = /^\/questions(?:\/([^/]+))?$/.exec((request.url ?? '').split('?')[0]);
  if (!match) return false;
  const id = match[1];
  if (request.method !== (id === undefined ? 'GET' : 'POST')) return false;
  const caller = callerName(request);
  if (caller === undefined) {
    reply(response, HTTP_UNAUTHORIZED, { error: 'caller not authenticated' });
    return true;
  }
  if (!OPERATOR.test(caller)) {
    reply(response, HTTP_FORBIDDEN, { error: `caller ${caller} refused` });
    return true;
  }
  if (id === undefined) {
    // The wait restarts once, the first time a person sees the question.
    for (const entry of open.values()) {
      if (entry.listed) continue;
      entry.listed = true;
      entry.restart();
    }
    const questions = [...open.values()].map((entry) => entry.question).sort((a, b) => a.asked.localeCompare(b.asked));
    reply(response, HTTP_OK, { questions });
    return true;
  }
  const answer = parseAnswer(await readJson<{ verdict: unknown; note: unknown }>(request, MAX_ANSWER_BODY_BYTES));
  const entry = open.get(id);
  if (!entry) {
    reply(response, HTTP_NOT_FOUND, { error: 'no open question with that id' });
    return true;
  }
  entry.settle(answer);
  reply(response, HTTP_OK, { ok: true });
  return true;
}

function parseAnswer(body: { verdict?: unknown; note?: unknown }): PersonAnswer {
  const { verdict, note } = body;
  if (verdict !== 'pass' && verdict !== 'fail') throw new BadRequest('verdict must be "pass" or "fail"');
  if (note === undefined) return { verdict };
  if (typeof note !== 'string') throw new BadRequest('note must be a string');
  if (note.length > MAX_NOTE_CHARS) throw new BadRequest(`note must be at most ${MAX_NOTE_CHARS} characters`);
  return { verdict, note };
}
