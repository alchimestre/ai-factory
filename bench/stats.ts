// Statistics helpers shared by the bench score scripts. Imports only Node built-ins.
import { readFileSync } from 'node:fs';

export const PERCENT = 100;
export const COST_DECIMALS = 3;

export function mean(values: number[]): number {
  return values.reduce((sum, value) => sum + value, 0) / values.length;
}

export function median(values: number[]): number {
  const sorted = [...values].sort((left, right) => left - right);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0 ? (sorted[middle - 1] + sorted[middle]) / 2 : sorted[middle];
}

// Upper middle value of the sorted values, as score.ts and score-orchestrator.ts always printed.
export function upperMedian(values: number[]): number {
  const sorted = [...values].sort((left, right) => left - right);
  return sorted[Math.floor(sorted.length / 2)];
}

// Reads a JSONL file: blank lines are skipped, a missing file or a malformed line throws.
export function readJsonl<T>(file: string): T[] {
  return readFileSync(file, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line) as T);
}
