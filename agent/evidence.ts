// What the launcher's inspection saw of the running app, and how the ui and ux reviewers get it.
export type Violation = { id: string; impact: string | null; help: string; nodes: number };
// A screenshot of '' was dropped to keep the request small.
export type Inspection = { path: string; screenshot: string; violations: Violation[] };
export type Evidence = { inspections: Inspection[] };

const SLACK_BYTES = 4_096;

// The evidence as the reviewer accepts it, or the reason it is refused.
export function parseEvidence(value: unknown): Evidence | string {
  const refusal = 'evidence must be {"inspections": [{"path", "screenshot", "violations"}]}';
  if (typeof value !== 'object' || value === null || !Array.isArray((value as Evidence).inspections)) return refusal;
  for (const item of (value as Evidence).inspections as unknown[]) {
    const entry = item as Partial<Inspection> | null;
    if (typeof entry !== 'object' || entry === null || typeof entry.path !== 'string' || typeof entry.screenshot !== 'string' || !Array.isArray(entry.violations)) return refusal;
  }
  return value as Evidence;
}

// Drops screenshots, last first, until the evidence plus `otherBytes` of request fits `limitBytes`. Violations are always kept.
export function fitEvidence(evidence: Evidence, otherBytes: number, limitBytes: number): Evidence {
  const inspections = evidence.inspections.map((inspection) => ({ ...inspection }));
  const size = () => otherBytes + SLACK_BYTES + Buffer.byteLength(JSON.stringify({ inspections }));
  for (let index = inspections.length - 1; index >= 0 && size() > limitBytes; index--) inspections[index].screenshot = '';
  return { inspections };
}

export function violationsText(evidence: Evidence): string {
  const lines = evidence.inspections.map(({ path, violations }) => {
    if (!violations.length) return `${path}: no accessibility violations found by axe-core`;
    const items = violations.map((violation) => `  - ${violation.id} (${violation.impact ?? 'no impact'}, ${violation.nodes} nodes): ${violation.help}`);
    return `${path}: ${violations.length} axe-core violations\n${items.join('\n')}`;
  });
  return `EVIDENCE: the running app, one screenshot per page below, in this order, and the accessibility violations axe-core found:\n${lines.join('\n')}`;
}

const BLOCKING_IMPACTS = ['critical', 'serious'];

// The accessibility violations a feature may not merge with: axe-core's critical and serious ones, one line each with its page.
export function blockingViolations(evidence: Evidence): string[] {
  return evidence.inspections.flatMap(({ path, violations }) => violations
    .filter((violation) => violation.impact !== null && BLOCKING_IMPACTS.includes(violation.impact))
    .map((violation) => `${path}: ${violation.id} (${violation.impact}, ${violation.nodes} nodes): ${violation.help}`));
}

export function screenshotsOf(evidence: Evidence): string[] {
  return evidence.inspections.map((inspection) => inspection.screenshot).filter(Boolean);
}
