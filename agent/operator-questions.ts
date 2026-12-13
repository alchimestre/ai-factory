// How the operator answers the judge's unsure verdicts: it polls the orchestrator's open questions and reads one line of stdin for each.
import { setTimeout as sleep } from 'node:timers/promises';

export const MAX_NOTE_CHARS = 2000;
export const MAX_ATTEMPTS = 3;
export const POLL_MS = 2000;

export type Question = { id: string; kind?: 'judge' | 'review'; feature: string; commit: string; scenarios?: string[]; findings?: string[]; asked: string };
export type Answer = { verdict: 'pass' | 'fail'; note?: string };

// `pass`, `fail` or `fail <note>`, in any case; null for anything else, a note over 2000 characters included.
export function parseAnswer(line: string): Answer | null {
  const match = /^(pass|fail)(?:\s+([\s\S]*))?$/i.exec(line.trim());
  if (!match) return null;
  const verdict = match[1].toLowerCase() as Answer['verdict'];
  const note = match[2]?.trim();
  if (verdict === 'pass') return match[2] === undefined ? { verdict } : null;
  if (!note) return { verdict };
  return note.length > MAX_NOTE_CHARS ? null : { verdict, note };
}

export type PollOptions = {
  baseUrl: string;
  signal: AbortSignal;
  // Resolves to the line typed, or undefined when there is no more input.
  ask: (prompt: string, signal: AbortSignal) => Promise<string | undefined>;
  fetch?: typeof fetch;
  print?: (text: string) => void;
  log?: (text: string) => void;
  intervalMs?: number;
};

// Polls until `signal` aborts. Each question id is handled once, whatever came of it.
export async function answerQuestions(options: PollOptions): Promise<void> {
  const { baseUrl, signal, ask, fetch: request = fetch, print = console.log, log = console.error, intervalMs = POLL_MS } = options;
  const seen = new Set<string>();
  while (!signal.aborted) {
    const questions = await list();
    for (const question of questions.filter((entry) => !seen.has(entry.id))) {
      if (signal.aborted) break;
      seen.add(question.id);
      const answer = await prompt(question);
      if (answer) await post(question.id, answer);
    }
    await sleep(intervalMs, undefined, { signal }).catch(() => undefined);
  }

  async function list(): Promise<Question[]> {
    try {
      const response = await request(`${baseUrl}/questions`, { signal: AbortSignal.any([signal, AbortSignal.timeout(intervalMs * 5)]) });
      if (!response.ok) {
        log(`questions: poll answered ${response.status}`);
        return [];
      }
      const { questions } = (await response.json()) as { questions?: Question[] };
      return Array.isArray(questions) ? questions : [];
    } catch (error) {
      if (!signal.aborted) log(`questions: poll failed: ${error instanceof Error ? error.message : String(error)}`);
      return [];
    }
  }

  async function prompt(question: Question): Promise<Answer | undefined> {
    if (question.kind === 'review') {
      print(`\nThe reviews dispute ${question.feature} at ${question.commit} (review question). Disputed findings:`);
      for (const finding of question.findings ?? []) print(`  - ${finding}`);
    } else {
      print(`\nThe judge is unsure about ${question.feature} at ${question.commit} (judge question). Scenarios:`);
      for (const scenario of question.scenarios ?? []) print(`  - ${scenario}`);
    }
    for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
      const line = await ask('Verdict (pass | fail [note]): ', signal).catch(() => undefined);
      if (line === undefined) return undefined;
      const answer = parseAnswer(line);
      if (answer) return answer;
      print(`Type "pass", or "fail" with an optional note of at most ${MAX_NOTE_CHARS} characters. (${attempt}/${MAX_ATTEMPTS})`);
    }
    print(`Skipping the question about ${question.feature}.`);
    return undefined;
  }

  async function post(id: string, answer: Answer): Promise<void> {
    try {
      const response = await request(`${baseUrl}/questions/${id}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(answer),
        signal: AbortSignal.timeout(intervalMs * 5),
      });
      if (response.status === 404) log(`questions: ${id} timed out or was already answered`);
      else if (!response.ok) log(`questions: answering ${id} gave ${response.status}`);
    } catch (error) {
      log(`questions: answering ${id} failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
}
