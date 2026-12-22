// Stack rules a language extension adds to the factory's own checks: an extension tool module exports `gates`.
export type Show = (spec: string) => Promise<string | undefined>;
// `changed` lists the repo-relative paths the branch adds or modifies against its merge base; deleted paths are excluded.
export type PushContext = { show: Show; base: string; integration: string; changed: string[] };
// `added` lists the names of the dependencies the branch adds, as the brief would write them.
export type PushCheck = { problems: string[]; notes: string[]; added?: string[] };
export type Gates = {
  skeletonFile?: (path: string, content: string) => string | undefined;
  brief?: (brief: string) => string | undefined;
  // `show(':<path>')` reads the staged tree, `show('<base>:<path>')` the merge base, `show('<integration>:<path>')` the integration tip.
  push?: (context: PushContext) => Promise<PushCheck>;
};

// The one port every app listens on.
export const FACTORY_PORT = 8080;

// What a language extension supplies to `runGates`: data only.
// `parseManifest` maps dependency name to version and throws when the text does not parse.
export type LanguageGates = {
  startPattern: RegExp;
  entryFile: string;
  manifest: string;
  parseManifest(text: string): Map<string, string>;
};

// Optional wording an extension keeps for its refusals and notes; each falls back to a neutral text.
export type Wording = {
  startAction?: string;
  changed?: (name: string, before: string, after: string) => string;
  added?: (name: string, version: string) => string;
};

// Each input is optional: a check runs when its input is given. A manifest text of `undefined` stands for an absent file.
export type GateInput = {
  brief?: string;
  file?: { path: string; content: string };
  manifests?: { head: string | undefined; base: string | undefined };
};
export type GateOutcome = { problems: string[]; notes: string[]; added: string[] };
// What the extension loader hands each tool module's `useShared`.
export type SharedGates = { runGates: typeof runGates };

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

// Runs, in order: the brief check, the port check, the dependency rule.
export function runGates(lang: LanguageGates, input: GateInput, wording: Wording = {}): GateOutcome {
  const outcome: GateOutcome = { problems: [], notes: [], added: [] };
  const start = input.brief?.match(lang.startPattern);
  if (start) outcome.problems.push(`The brief names the start command "${start[0]}": the factory ${wording.startAction ?? 'starts'} the app; remove it.`);
  const port = String(FACTORY_PORT);
  if (input.file?.path === lang.entryFile && !input.file.content.includes(port)) outcome.problems.push(`${lang.entryFile} must listen on port ${port}`);
  if (input.manifests) checkDependencies(lang, wording, input.manifests.head, input.manifests.base, outcome);
  return outcome;
}

function checkDependencies(lang: LanguageGates, wording: Wording, headText: string | undefined, baseText: string | undefined, outcome: GateOutcome): void {
  const read = (text: string | undefined): Map<string, string> | undefined => {
    if (text === undefined) return new Map();
    try {
      return lang.parseManifest(text);
    } catch (error) {
      outcome.problems.push(`${lang.manifest} does not parse: ${messageOf(error)}`);
      return undefined;
    }
  };
  const head = read(headText);
  const base = read(baseText);
  if (!head || !base) return;
  for (const [name, version] of head) {
    const before = base.get(name);
    if (before === undefined || before === version) continue;
    const detail = `${before} on integration, ${version} here`;
    const neutral = `the version of the dependency ${name} changed (${detail}); restore it to the integration version in ${lang.manifest}`;
    outcome.problems.push(wording.changed ? wording.changed(name, before, version) : neutral);
  }
  const added = [...head].filter(([name]) => !base.has(name));
  const note = wording.added ?? ((name: string, version: string) => `${name}@${version}`);
  if (added.length) outcome.notes.push(`Added dependencies: ${added.map(([name, version]) => note(name, version)).join(', ')}`);
  outcome.added.push(...added.map(([name]) => name));
}

const registered: Gates[] = [];

export function registerGates(gates: Gates): void {
  registered.push(gates);
}

export function skeletonFileProblem(path: string, content: string): string | undefined {
  for (const gates of registered) {
    const problem = gates.skeletonFile?.(path, content);
    if (problem) return problem;
  }
  return undefined;
}

export function briefProblem(brief: string): string | undefined {
  for (const gates of registered) {
    const problem = gates.brief?.(brief);
    if (problem) return problem;
  }
  return undefined;
}

export async function pushCheck(context: PushContext): Promise<PushCheck> {
  const checks = await Promise.all(registered.map((gates) => gates.push?.(context)));
  const done = checks.filter((check) => check !== undefined);
  return { problems: done.flatMap((check) => check.problems), notes: done.flatMap((check) => check.notes), added: done.flatMap((check) => check.added ?? []) };
}
