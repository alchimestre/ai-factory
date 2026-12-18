import { setTimeout as sleep } from 'node:timers/promises';
import { messageOf } from './service.ts';

export type Finding = { text: string; blocking: boolean };
// Set on every delivered outcome; only in judge mode did it decide delivery.
export type ReviewOutcome = { ran: true; approved: boolean; findings: Finding[] } | { ran: false; error: string };
export const MAX_REVIEW_ERROR_CHARS = 500;
export const REVIEW_WAIT_MS = 600_000;

export function failedReview(error: unknown): { ran: false; error: string } {
  return { ran: false, error: messageOf(error).slice(0, MAX_REVIEW_ERROR_CHARS) };
}

// Waits, within one bound, for every pending review. One still unsettled at the bound did not run.
export async function collectReviews(pending: Map<string, Promise<ReviewOutcome>>, timeoutMs = REVIEW_WAIT_MS): Promise<Map<string, ReviewOutcome>> {
  const settled = new Map<string, ReviewOutcome>();
  const all = Promise.all([...pending].map(([feature, review]) => review.then((outcome) => void settled.set(feature, outcome), (error) => void settled.set(feature, failedReview(error)))));
  const stop = new AbortController();
  await Promise.race([all, sleep(timeoutMs, undefined, { signal: stop.signal }).catch(() => undefined)]);
  stop.abort();
  const outcomes = new Map<string, ReviewOutcome>();
  for (const feature of pending.keys()) {
    outcomes.set(feature, settled.get(feature) ?? { ran: false, error: `the review timed out: it had not finished after ${timeoutMs} ms` });
  }
  return outcomes;
}

export function reviewLines(outcomes: Map<string, ReviewOutcome>): string[] {
  return [...outcomes].map(([feature, review]) => {
    if (!review.ran) return `- ${feature}: the review did not run: ${review.error}`;
    const found = review.findings.map((finding) => finding.text).join('; ') || 'none';
    return `- ${feature}: ${review.approved ? 'approved' : 'did not approve'}; findings: ${found}`;
  });
}
