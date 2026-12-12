const NOT_FEATURES = new Set(['assumptions', 'too large', 'shared skeleton']);
const FENCE = /^ {0,3}(`{3,}|~{3,})/;

// The `## ` sections of a plan, in order, each with its trimmed body. A section runs from its heading to the next one; headings inside fenced code blocks do not count.
function sections(plan: string): Array<[string, string]> {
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

// Maps each feature of a plan to its brief.
export function parsePlan(plan: string): Map<string, string> {
  return new Map(sections(plan).filter(([name]) => !NOT_FEATURES.has(name.toLowerCase())));
}

// The body of the `## Shared skeleton` section, or undefined when the plan has none.
export function planSkeleton(plan: string): string | undefined {
  return sections(plan).find(([name]) => name.toLowerCase() === 'shared skeleton')?.[1];
}
