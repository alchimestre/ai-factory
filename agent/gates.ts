// Stack rules a language extension adds to the factory's own checks: an extension tool module exports `gates`.
export type Show = (spec: string) => Promise<string | undefined>;
export type PushContext = { show: Show; base: string; integration: string };
// `added` lists the names of the dependencies the branch adds, as the brief would write them.
export type PushCheck = { problems: string[]; notes: string[]; added?: string[] };
export type Gates = {
  skeletonFile?: (path: string, content: string) => string | undefined;
  brief?: (brief: string) => string | undefined;
  // `show(':<path>')` reads the staged tree, `show('<base>:<path>')` the merge base, `show('<integration>:<path>')` the integration tip.
  push?: (context: PushContext) => Promise<PushCheck>;
};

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
