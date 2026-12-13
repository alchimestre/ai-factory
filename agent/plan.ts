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

// The sections of a plan that are complete. While the reply still streams (`ended` false), the last section may still grow.
export function completeSections(plan: string, ended = true): Array<[string, string]> {
  const all = sections(plan);
  return ended ? all : all.slice(0, -1);
}

// Maps each feature of a plan to its brief.
export function parsePlan(plan: string, ended = true): Map<string, string> {
  return new Map(completeSections(plan, ended).filter(([name]) => !NOT_FEATURES.has(name.toLowerCase())));
}

// The body of the `## Shared skeleton` section, or undefined when the plan has none.
export function planSkeleton(plan: string, ended = true): string | undefined {
  return completeSections(plan, ended).find(([name]) => name.toLowerCase() === 'shared skeleton')?.[1];
}

// The body of the `## Design system` section, or undefined when the plan has none.
export function planDesign(plan: string, ended = true): string | undefined {
  return completeSections(plan, ended).find(([name]) => name.toLowerCase() === 'design system')?.[1];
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
    const names = value.split(',').map((part) => /^[\s`*_]*([a-z0-9-]+)/i.exec(part)?.[1] ?? '');
    return names.filter((name) => name !== '' && name.toLowerCase() !== 'none');
  }
  return [];
}
