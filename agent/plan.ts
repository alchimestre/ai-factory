const NOT_FEATURES = new Set(['assumptions', 'too large', 'shared skeleton', 'design system', 'outline']);
const FENCE = /^ {0,3}(`{3,}|~{3,})/;
const DEPENDS_ON = /^\s*(?:[-*]\s+)?(?:\*\*)?depends on(?:\*\*)?\s*:\s*(?:\*\*)?(.*)$/i;

// The `## ` sections of a plan, in order, each with its trimmed body. A section runs from its heading to the next one; headings inside fenced code blocks do not count.
export function sections(plan: string): Array<[string, string]> {
  const found: Array<[string, string]> = [];
  let name: string | undefined;
  let body: string[] = [];
  let fence: string | undefined;
  const finish = () => {
    if (name !== undefined) found.push([name, body.join('\n').trim()]);
  };
  for (const line of plan.split(/\r?\n/)) {
    const marker = FENCE.exec(line)?.[1];
    if (marker) {
      if (!fence) fence = marker;
      else if (marker[0] === fence[0] && marker.length >= fence.length && line.trim() === marker) fence = undefined;
    } else if (!fence && line.startsWith('## ')) {
      finish();
      name = line.slice(3).trim();
      body = [];
      continue;
    }
    body.push(line);
  }
  finish();
  return found;
}

// The sections of a plan that are complete: all of them, since the reply is whole.
export function completeSections(plan: string): Array<[string, string]> {
  return sections(plan);
}

// Maps each feature of a plan to its brief.
export function parsePlan(plan: string): Map<string, string> {
  return new Map(completeSections(plan).filter(([name]) => !NOT_FEATURES.has(name.toLowerCase())));
}

// The body of the `## Shared skeleton` section, or undefined when the plan has none.
export function planSkeleton(plan: string): string | undefined {
  return completeSections(plan).find(([name]) => name.toLowerCase() === 'shared skeleton')?.[1];
}

// The body of the `## Design system` section, or undefined when the plan has none.
export function planDesign(plan: string): string | undefined {
  return completeSections(plan).find(([name]) => name.toLowerCase() === 'design system')?.[1];
}

// The body of the named section (lower case), or undefined.
export function planSection(plan: string, name: string): string | undefined {
  return sections(plan).find(([heading]) => heading.toLowerCase() === name)?.[1];
}

// The feature names on a brief's `Depends on` line; `none` and a missing line name nothing.
export function dependenciesOf(brief: string): string[] {
  for (const line of brief.split(/\r?\n/)) {
    const value = DEPENDS_ON.exec(line)?.[1];
    if (value === undefined) continue;
    return splitDependencies(value);
  }
  return [];
}

// The feature names in a `Depends on` value: the leading name of each comma-separated entry; `none` and empty entries name nothing.
function splitDependencies(value: string): string[] {
  const names = value.split(',').map((part) => /^[\s`*_]*([a-z0-9-]+)/i.exec(part)?.[1] ?? '');
  return names.filter((name) => name !== '' && name.toLowerCase() !== 'none');
}

const OUTLINE_LINE = /^\s*[-*]\s+`?([a-z0-9-]+)`?\s+(?:—|–|--?)\s*depends on\s*:\s*(.*)$/i;

// One outline line `- <name> — Depends on: <names | none>` as a feature, or null when it does not read that way.
export function parseOutlineLine(line: string): { name: string; dependsOn: string[] } | null {
  const match = OUTLINE_LINE.exec(line);
  if (!match) return null;
  const entries = match[2].split(',').map((part) => part.trim().replace(/^[`*_]+|[`*_]+$/g, '').trim());
  if (!entries.every((entry) => /^[a-z0-9-]+$/i.test(entry))) return null;
  return { name: match[1], dependsOn: splitDependencies(match[2]) };
}

const OUTLINE_MARK = '\nOutline:\n';
const FEATURE_MARK = '\n\nFeature: ';
// The orchestrator appends its Outline after the specification, so the last `Outline:` line is the real one.
export function outlineOf(request: string): string {
  const start = request.lastIndexOf(OUTLINE_MARK);
  if (start < 0) return '';
  const body = request.slice(start + OUTLINE_MARK.length);
  const end = body.indexOf(FEATURE_MARK);
  return end < 0 ? body : body.slice(0, end);
}
// The features of a planner's outline, in order, from lines `- <name> — Depends on: <names | none>`; any other line is skipped.
export function parseOutline(text: string): { name: string; dependsOn: string[] }[] {
  const found = new Map<string, string[]>();
  for (const line of text.split(/\r?\n/)) {
    const parsed = parseOutlineLine(line);
    if (!parsed || found.has(parsed.name)) continue;
    found.set(parsed.name, parsed.dependsOn);
  }
  return [...found].map(([name, dependsOn]) => ({ name, dependsOn }));
}
