import { briefFor, SHARED_SKELETON_LINE, usesDesign } from './brief.ts';
import { DESIGNER_TIMEOUT_MS } from './designer.ts';
import { completeSections, dependenciesOf, parseOutline, parsePlan, planDesign, planSection } from './plan.ts';
import { messageOf } from './service.ts';
import type { SkeletonFile } from './skeleton.ts';

// The outcome of delivering and integrating one feature, as `deliver_plan` words it.
export type FeatureResult = { text: string; isError: boolean; delivered: boolean; integrated: boolean; branch?: string; sha?: string };
export type PlanDeps = {
  // The planner's whole reply.
  reply: Promise<string>;
  deliver: (feature: string, brief: string) => Promise<FeatureResult>;
  // Keeps the plan so features the factory failed to deliver can be delivered again.
  store: (plan: string, skeleton?: SkeletonFile[]) => Promise<void>;
  // Registers where the planner's skeleton files go; returns the call that stops them. Without it none are published.
  // `accept` answers the build feedback that refuses the files, or undefined once they are taken.
  subscribeSkeleton?: (accept: (files: SkeletonFile[]) => Promise<string | undefined>) => () => void;
  // Builds and starts the skeleton files on integration's code without moving integration; the build feedback when that fails. Without it the files go unchecked.
  checkSkeleton?: (files: SkeletonFile[]) => Promise<string | undefined>;
  // Puts the skeleton files on integration. Called once, before the first feature starts; a rejection keeps every feature from starting.
  installSkeleton?: (files: SkeletonFile[]) => Promise<void>;
  // The final integration check over the delivered features; without it none runs.
  integrate?: (features: { feature: string; branch: string; sha: string }[]) => Promise<string>;
  // Registers where the planner's published sections go; returns the call that stops them. Without it nothing is published.
  subscribe?: (accept: (heading: string, text: string) => void) => () => void;
  // Asks the planner, in its own conversation, for one feature's brief given the published outline. `attempt` is 0, then 1 for the retry.
  // Without it a published outline is only kept.
  brief?: (feature: string, outline: string, attempt: number) => Promise<string>;
  // Whether the planner requested a design system for this plan. A finished reply waits for a design system its briefs rely on only then.
  designRequested(): boolean;
  // How long a finished reply waits for that design system; DESIGNER_TIMEOUT_MS by default.
  designWaitMs?: number;
  // The given features the judge has no acceptance scenarios for. Called once, when the feature list is final and before any feature starts.
  // When some but not all features are listed, those listed are refused. A rejection refuses nothing.
  scenariosMissing?: (features: string[]) => Promise<string[]>;
  // Called once per planned feature when its outcome is final: delivered and integrated, failed, blocked or never started.
  settled?: (feature: string, result: FeatureResult) => void;
  // Called once per wave (`Depends on` depth, 1 for features with no dependency), in wave order, once every feature of the wave has settled
  // and the feature list is final. `integrated`: every feature delivered and integrated so far; `last`: the highest wave. Returns the wave's end-to-end text.
  // `planFeatures`: every feature of the plan, including those whose brief never arrived.
  waveSettled?: (wave: number, features: string[], integrated: string[], last: boolean, planFeatures: string[]) => Promise<string>;
};
// Attempts `requestBrief` makes per feature (0 and 1); the re-ask for a missing skeleton uses the next one.
const BRIEF_ATTEMPTS = 2;
const NO_SKELETON_NOTE = 'This plan has no shared skeleton: set sharedSkeleton to false.';
const usesSkeleton = (brief: string): boolean => brief.split('\n').some((line) => line.trim().replace(/^- /, '').trim() === SHARED_SKELETON_LINE);
type Verdict = 'ok' | 'bad' | 'absent';
type Slot = { promise: Promise<Verdict>; settle: (verdict: Verdict) => void };

function notStarted(blocker: string | undefined): FeatureResult {
  const text = blocker ? `Not started: blocked by ${blocker}.` : 'Not started: its dependencies form a cycle.';
  return { text, isError: false, delivered: false, integrated: false };
}

// Depth of `name`: 0 when it is in a cycle or needs one, else 1 + the deepest of its dependencies (1 for none). Dependencies outside `deps` are ignored.
function depthOf(name: string, deps: Map<string, string[]>, depths: Map<string, number>, visiting: Set<string>): number {
  const known = depths.get(name);
  if (known !== undefined) return known;
  if (visiting.has(name)) return 0;
  visiting.add(name);
  let deepest = 0;
  for (const need of deps.get(name) ?? []) {
    if (!deps.has(need)) continue;
    const d = depthOf(need, deps, depths, visiting);
    if (d === 0) {
      deepest = -1;
      break;
    }
    if (deepest >= 0) deepest = Math.max(deepest, d);
  }
  visiting.delete(name);
  const result = deepest < 0 ? 0 : deepest + 1;
  depths.set(name, result);
  return result;
}

// The wave depth of each feature: 0 for one with no dependency, 1 for one needing only those, and so on.
// Features in a cycle, or depending on one, are left out.
export function waveDepths(features: { feature: string; dependsOn: string[] }[]): Map<string, number> {
  const deps = new Map<string, string[]>(features.map(({ feature, dependsOn }): [string, string[]] => [feature, dependsOn]));
  const depths = new Map<string, number>();
  const visiting = new Set<string>();
  const result = new Map<string, number>();
  for (const { feature } of features) {
    const d = depthOf(feature, deps, depths, visiting);
    if (d > 0) result.set(feature, d - 1);
  }
  return result;
}

export type OutcomeParts = {
  // Set when the shared skeleton could not be put on integration.
  skeletonFailure?: string;
  outcomes: string[];
  delivered: string[];
  blocked: string[];
  endToEnd: string[];
  finalIntegration: string;
  // Already worded; 'none' when the plan has no such section.
  assumptions: string;
  tooLarge: string;
  report: string[];
};

// The text `deliverPlan` returns; a planner error adds one closing line naming it.
export function outcomeReport(parts: OutcomeParts, plannerError?: string): string {
  return [
    ...(parts.skeletonFailure === undefined ? [] : [`Shared skeleton: not put on integration, no feature started: ${parts.skeletonFailure}`]),
    `Outcomes:\n${parts.outcomes.join('\n\n') || 'The plan names no feature.'}`,
    `Delivered (branch and commit):\n${parts.delivered.join('\n') || 'none'}`,
    `Blocked:\n${parts.blocked.join('\n') || 'none'}`,
    `End-to-end:\n${parts.endToEnd.join('\n\n') || 'none'}`,
    `Final integration:\n${parts.finalIntegration}`,
    `Assumptions:\n${parts.assumptions}`,
    `Too large:\n${parts.tooLarge}`,
    `Report:\n${parts.report.join('\n') || 'none'}`,
    ...(plannerError === undefined ? [] : [`planner failed: ${plannerError}`]),
  ].join('\n\n');
}

export async function deliverPlan(io: PlanDeps): Promise<string> {
  // The reply, once it has arrived.
  let text = '';
  let ended = false;
  // Published sections by lower-case heading; the first publication of a heading is kept.
  const published = new Map<string, string>();
  const started = new Set<string>();
  const results = new Map<string, FeatureResult>();
  const blocked = new Map<string, string>();
  const dependencies = new Map<string, string[]>();
  const slots = new Map<string, Slot>();
  const runs: Promise<void>[] = [];
  const briefRequests: Promise<void>[] = [];
  const outlineDeps = new Map<string, string[]>();
  const outlineNames: string[] = [];
  // Features whose outcome is final, the wave reports so far and whether the feature list is final.
  const settledNames = new Set<string>();
  const waveTexts: Promise<string>[] = [];
  let listFinal = false;

  // Reports every next wave whose features have all settled; features in a cycle, or depending on one, belong to no wave.
  const reportWaves = () => {
    if (!io.waveSettled || !listFinal) return;
    const names = [...new Set([...outlineNames, ...started])];
    const depths = waveDepths(names.map((feature) => ({ feature, dependsOn: outlineDeps.get(feature) ?? dependencies.get(feature) ?? [] })));
    const waves = new Map<number, string[]>();
    for (const [name, d] of depths) waves.set(d + 1, [...(waves.get(d + 1) ?? []), name]);
    const highest = Math.max(0, ...waves.keys());
    while (waveTexts.length < highest) {
      const wave = waveTexts.length + 1;
      const members = waves.get(wave) ?? [];
      if (!members.every((name) => settledNames.has(name))) return;
      const integrated = names.filter((name) => results.get(name)?.delivered && results.get(name)?.integrated);
      const planFeatures = [...new Set([...names, ...parsePlan(assemble()).keys()])];
      let call: Promise<string>;
      try {
        call = Promise.resolve(io.waveSettled(wave, members, integrated, wave === highest, planFeatures));
      } catch (error) {
        call = Promise.reject(error);
      }
      waveTexts.push(call.then((value) => (typeof value === 'string' ? value : ''), (error) => {
        console.error(`waveSettled failed for wave ${wave}: ${error}`);
        return '';
      }));
    }
  };

  const slot = (name: string): Slot => {
    let found = slots.get(name);
    if (!found) {
      const { promise, resolve } = Promise.withResolvers<Verdict>();
      let open = true;
      const settle = (verdict: Verdict) => {
        resolve(verdict);
        if (!open || verdict === 'absent') return;
        open = false;
        settledNames.add(name);
        io.settled?.(name, results.get(name) ?? notStarted(blocked.get(name)));
        reportWaves();
      };
      slots.set(name, (found = { promise, settle }));
    }
    return found;
  };

  // The skeleton files of the plan and the outcome of putting them on integration: undefined when it worked or there is none.
  let skeleton: SkeletonFile[] = [];
  let skeletonInstall: Promise<string | undefined> | undefined;

  const run = async (feature: string, brief: string, needs: string[]) => {
    const verdicts = await Promise.all(needs.map((need) => slot(need).promise));
    const bad = needs.find((_, index) => verdicts[index] !== 'ok');
    if (bad !== undefined) {
      blocked.set(feature, bad);
      slot(feature).settle('bad');
      return;
    }
    const skeletonFailure = await skeletonInstall;
    if (skeletonFailure !== undefined) {
      results.set(feature, { text: `Not started: the shared skeleton could not be put on integration: ${skeletonFailure}`, isError: true, delivered: false, integrated: false });
      slot(feature).settle('bad');
      return;
    }
    let result: FeatureResult;
    try {
      result = await io.deliver(feature, brief);
    } catch (error) {
      result = { text: `The factory failed, not the code: ${error}`, isError: true, delivered: false, integrated: false };
    }
    results.set(feature, result);
    slot(feature).settle(result.delivered && result.integrated ? 'ok' : 'bad');
  };

  // The plan so far: the published sections, then the reply's complete sections that were not published. Without
  // publications it is the reply itself.
  const assemble = (): string => {
    if (!published.size) return text;
    const own = [...published].map(([heading, body]) => `## ${heading}\n${body}`);
    const rest = completeSections(text).filter(([name]) => !published.has(name.toLowerCase())).map(([name, body]) => `## ${name}\n${body}`);
    return [...own, ...rest].join('\n\n');
  };
  let designArrived = () => {};
  const designPublished = new Promise<void>((resolve) => (designArrived = resolve));

  // No feature starts before the scenario check has answered, when there is one.
  let open = !io.scenariosMissing;
  let gate: Promise<void> | undefined;
  const check = async (features: string[]): Promise<void> => {
    try {
      if (io.scenariosMissing && features.length) {
        const missing = (await io.scenariosMissing(features)).filter((name) => features.includes(name));
        if (missing.length < features.length) {
          for (const name of new Set(missing)) {
            if (started.has(name)) continue;
            started.add(name);
            dependencies.set(name, []);
            results.set(name, { text: `Not started: the judge has no acceptance scenarios for ${name}.`, isError: false, delivered: false, integrated: false });
            slot(name).settle('bad');
          }
        }
      }
    } catch {
      // The check is advisory: every feature starts as it would without it.
    }
    open = true;
    launch();
  };

  // Starts every feature whose brief is complete and not yet started.
  function launch() {
    if (!open) return;
    const plan = assemble();
    const briefs = parsePlan(plan);
    const design = planDesign(plan);
    for (const [feature, raw] of briefs) {
      if (started.has(feature)) continue;
      const stored = briefFor(briefs, feature, skeleton, design);
      // The skeleton section follows the features: until the reply ends, a brief that relies on it waits.
      if ('error' in stored && !ended) continue;
      started.add(feature);
      const needs = outlineDeps.get(feature) ?? dependenciesOf(raw);
      dependencies.set(feature, needs);
      if ('error' in stored) {
        results.set(feature, { text: stored.error, isError: true, delivered: false, integrated: false });
        slot(feature).settle('bad');
      } else {
        runs.push(run(feature, stored.brief, needs));
      }
    }
  }

  // Once no more features can arrive: a dependency never planned, or one in a cycle, can never be delivered.
  const settleRest = () => {
    for (const name of slots.keys()) if (!started.has(name)) slot(name).settle('absent');
    const reaches = (from: string, target: string, seen = new Set<string>()): boolean =>
      (dependencies.get(from) ?? []).some((next) => next === target || (!seen.has(next) && seen.add(next) && reaches(next, target, seen)));
    for (const feature of started) if (reaches(feature, feature)) slot(feature).settle('bad');
  };

  // Asks for one feature's brief, twice at most; a brief that never comes is reported as that feature's outcome.
  const requestBrief = async (feature: string, outline: string) => {
    let failure: unknown;
    for (let attempt = 0; attempt < BRIEF_ATTEMPTS; attempt++) {
      try {
        const reply = await (io.brief as NonNullable<PlanDeps['brief']>)(feature, outline, attempt);
        const brief = reply.replace(/^\s*## .*\n/, '').trim();
        if (!brief) throw new Error('the planner replied with no brief');
        if (!published.has(feature)) published.set(feature, brief);
        launch();
        return;
      } catch (error) {
        failure = error;
      }
    }
    if (started.has(feature)) return;
    started.add(feature);
    dependencies.set(feature, outlineDeps.get(feature) ?? []);
    const message = messageOf(failure);
    results.set(feature, { text: `Not delivered: the planner could not write the brief: ${message}`, isError: true, delivered: false, integrated: false });
    slot(feature).settle('bad');
  };
  // The skeleton section follows the features, so only now is it known that none came: each brief relying on one is asked for once more.
  const rebriefWithoutSkeleton = async () => {
    const ask = io.brief;
    if (!ask || skeleton.length) return;
    const plan = assemble();
    const outline = `${planSection(plan, 'outline') ?? ''}\n${NO_SKELETON_NOTE}`;
    const reliant = [...parsePlan(plan)].filter(([feature, brief]) => !started.has(feature) && usesSkeleton(brief));
    await Promise.all(reliant.map(async ([feature]) => {
      try {
        const reply = await ask(feature, outline, BRIEF_ATTEMPTS);
        const brief = reply.replace(/^\s*## .*\n/, '').trim();
        if (brief) published.set(feature, brief);
      } catch {
        // The brief stays as it was and the feature fails as without a re-ask.
      }
    }));
  };
  const startBriefs = (outline: string) => {
    const features = parseOutline(outline);
    if (!io.brief || !features.length) return;
    for (const { name, dependsOn } of features) {
      outlineNames.push(name);
      outlineDeps.set(name, dependsOn);
    }
    listFinal = true;
    gate ??= check(outlineNames);
    for (const { name } of features) briefRequests.push(requestBrief(name, outline));
  };

  const unsubscribeSkeleton = io.subscribeSkeleton?.(async (files) => {
    if (ended || skeletonInstall) return undefined;
    const failure = await io.checkSkeleton?.(files);
    if (failure !== undefined) return failure;
    if (ended || skeletonInstall) return undefined;
    skeleton = files;
    skeletonInstall = (io.installSkeleton?.(files) ?? Promise.resolve()).then(() => undefined, (error) => String(error));
    launch();
    return undefined;
  });
  const unsubscribe = io.subscribe?.((heading, body) => {
    const key = heading.toLowerCase();
    if (ended || published.has(key)) return;
    published.set(key, body);
    if (key === 'outline') startBriefs(body);
    if (key === 'design system') designArrived();
    launch();
  });
  // Set when the reply failed after features started: the report then names it.
  let plannerFailure: { message: string } | undefined;
  try {
    text = await io.reply;
    gate ??= check([...parsePlan(assemble()).keys()]);
    launch();
  } catch (error) {
    // A reply that failed has no final feature list to check: what was published starts as it would without the check.
    if (!open && !gate) {
      open = true;
      launch();
    }
    unsubscribe?.();
    unsubscribeSkeleton?.();
    await gate;
    await Promise.all(briefRequests);
    settleRest();
    if (started.size) await io.store(assemble(), skeleton);
    await Promise.all(runs);
    if (!started.size) throw error;
    plannerFailure = { message: messageOf(error) };
  }
  if (!plannerFailure) await Promise.all(briefRequests);
  // Kept until the briefs are in, and the design system they rely on, so a design the designer answers late still counts.
  const waitingPlan = assemble();
  if (!plannerFailure && io.designRequested() && planDesign(waitingPlan) === undefined && [...parsePlan(waitingPlan).values()].some(usesDesign)) {
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([designPublished, new Promise<void>((resolve) => (timer = setTimeout(resolve, io.designWaitMs ?? DESIGNER_TIMEOUT_MS)))]);
    clearTimeout(timer);
  }
  if (!plannerFailure) {
    unsubscribe?.();
    unsubscribeSkeleton?.();
    await gate;
    await rebriefWithoutSkeleton();
    ended = true;
    listFinal = true;
    launch();
    settleRest();
    reportWaves();
  }
  const plan = assemble();
  if (!plannerFailure) {
    await io.store(plan, skeleton);
    await Promise.all(runs);
  }
  const endToEnd = (await Promise.all(waveTexts)).filter((value) => value.trim() !== '');

  const order = [...new Set([...outlineNames, ...parsePlan(plan).keys()])];
  const outcomes = order.map((feature) => {
    const result = results.get(feature);
    if (result) return `${feature}: ${result.text}`;
    return `${feature}: not started: a dependency was not delivered.`;
  });
  const deliveredFeatures = order.flatMap((feature) => {
    const result = results.get(feature);
    return result?.delivered && result.branch && result.sha ? [{ feature, branch: result.branch, sha: result.sha }] : [];
  });
  const delivered = deliveredFeatures.map(({ feature, branch, sha }) => `${feature}: ${branch} ${sha}`);
  let finalIntegration = 'none';
  if (io.integrate && deliveredFeatures.length) {
    try {
      finalIntegration = await io.integrate(deliveredFeatures);
    } catch (error) {
      finalIntegration = `Final integration failed, not the code: ${error}`;
    }
  }
  const blockedLines = order.filter((feature) => blocked.has(feature)).map((feature) => `${feature}: blocked by ${blocked.get(feature)}`);
  const reportLines = order.map((feature) => {
    const result = results.get(feature);
    const state = result?.delivered ? 'delivered' : !result || blocked.has(feature) ? 'blocked' : 'not delivered';
    return `${feature}: ${state}; on integration: ${result?.integrated ? 'yes' : 'no'}`;
  });
  const skeletonFailure = await skeletonInstall;
  return outcomeReport(
    { skeletonFailure, outcomes, delivered, blocked: blockedLines, endToEnd, finalIntegration, assumptions: planSection(plan, 'assumptions') ?? 'none', tooLarge: planSection(plan, 'too large') ?? 'none', report: reportLines },
    plannerFailure?.message,
  );
}
