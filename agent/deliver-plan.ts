import { briefFor } from './brief.ts';
import { DESIGNER_TIMEOUT_MS } from './designer-timeout.ts';
import { completeSections, dependenciesOf, parsePlan, planDesign, planSection, planSkeleton } from './plan.ts';

// The outcome of delivering and integrating one feature, as `deliver_feature` words it.
export type FeatureResult = { text: string; isError: boolean; delivered: boolean; integrated: boolean; branch?: string; sha?: string };
export type PlanDeps = {
  // The planner's reply, as it arrives.
  chunks: AsyncIterable<string>;
  deliver: (feature: string, brief: string) => Promise<FeatureResult>;
  // Keeps the plan so `deliver_feature` can deliver one feature again; `ended` is false when the reply broke off.
  store: (plan: string, ended: boolean) => Promise<void>;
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
  // Called once per planned feature when its outcome is final: delivered and integrated, failed, blocked or never started.
  settled?: (feature: string, result: FeatureResult) => void;
};
type Verdict = 'ok' | 'bad' | 'absent';
const DESIGN_LINE = /^\s*(?:- )?Design system: yes\s*$/m;

const OUTLINE_LINE = /^\s*[-*]\s+`?([a-z0-9-]+)`?\s+(?:—|–|--?)\s*depends on\s*:\s*(.*)$/i;

// One outline line `- <name> — Depends on: <names | none>` as a feature, or null when it does not read that way.
export function parseOutlineLine(line: string): { name: string; dependsOn: string[] } | null {
  const match = OUTLINE_LINE.exec(line);
  if (!match) return null;
  const dependsOn = match[2].split(',').map((part) => part.replace(/[`*_\s]/g, '')).filter((part) => part !== '' && part.toLowerCase() !== 'none');
  return { name: match[1], dependsOn };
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
type Slot = { promise: Promise<Verdict>; settle: (verdict: Verdict) => void };

function notStarted(blocker: string | undefined): FeatureResult {
  const text = blocker ? `Not started: blocked by ${blocker}.` : 'Not started: its dependencies form a cycle.';
  return { text, isError: false, delivered: false, integrated: false };
}

export async function deliverPlan(io: PlanDeps): Promise<string> {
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

  const slot = (name: string): Slot => {
    let found = slots.get(name);
    if (!found) {
      const { promise, resolve } = Promise.withResolvers<Verdict>();
      let open = true;
      const settle = (verdict: Verdict) => {
        resolve(verdict);
        if (!open || verdict === 'absent') return;
        open = false;
        io.settled?.(name, results.get(name) ?? notStarted(blocked.get(name)));
      };
      slots.set(name, (found = { promise, settle }));
    }
    return found;
  };

  const run = async (feature: string, brief: string, needs: string[]) => {
    const verdicts = await Promise.all(needs.map((need) => slot(need).promise));
    const bad = needs.find((_, index) => verdicts[index] !== 'ok');
    if (bad !== undefined) {
      blocked.set(feature, bad);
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
  // publications it is the reply itself. Whether its last section may still grow follows from `ended` only then.
  const assemble = (reached: boolean): string => {
    if (!published.size) return text;
    const own = [...published].map(([heading, body]) => `## ${heading}\n${body}`);
    const rest = completeSections(text, reached).filter(([name]) => !published.has(name.toLowerCase())).map(([name, body]) => `## ${name}\n${body}`);
    return [...own, ...rest].join('\n\n');
  };
  const growing = () => !published.size && !ended;
  let designArrived = () => {};
  const designPublished = new Promise<void>((resolve) => (designArrived = resolve));

  // Starts every feature whose brief is complete and not yet started.
  const launch = () => {
    const plan = assemble(ended);
    const briefs = parsePlan(plan, !growing());
    const skeleton = planSkeleton(plan, !growing());
    const design = planDesign(plan, !growing());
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
  };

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
    for (let attempt = 0; attempt < 2; attempt++) {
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
    const message = failure instanceof Error ? failure.message : String(failure);
    results.set(feature, { text: `Not delivered: the planner could not write the brief: ${message}`, isError: true, delivered: false, integrated: false });
    slot(feature).settle('bad');
  };
  const startBriefs = (outline: string) => {
    const features = parseOutline(outline);
    if (!io.brief || !features.length) return;
    for (const { name, dependsOn } of features) {
      outlineNames.push(name);
      outlineDeps.set(name, dependsOn);
    }
    for (const { name } of features) briefRequests.push(requestBrief(name, outline));
  };

  const unsubscribe = io.subscribe?.((heading, body) => {
    const key = heading.toLowerCase();
    if (ended || published.has(key)) return;
    published.set(key, body);
    if (key === 'outline') startBriefs(body);
    if (key === 'design system') designArrived();
    launch();
  });
  try {
    for await (const chunk of io.chunks) {
      text += chunk;
      launch();
    }
  } catch (error) {
    unsubscribe?.();
    await Promise.all(briefRequests);
    settleRest();
    if (started.size) await (published.size ? io.store(assemble(false), true) : io.store(text, false));
    await Promise.all(runs);
    throw error;
  }
  await Promise.all(briefRequests);
  // Kept until the briefs are in, and the design system they rely on, so a design the designer answers late still counts.
  const waitingPlan = assemble(true);
  if (io.designRequested() && planDesign(waitingPlan) === undefined && [...parsePlan(waitingPlan).values()].some((brief) => DESIGN_LINE.test(brief))) {
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([designPublished, new Promise<void>((resolve) => (timer = setTimeout(resolve, io.designWaitMs ?? DESIGNER_TIMEOUT_MS)))]);
    clearTimeout(timer);
  }
  unsubscribe?.();
  ended = true;
  launch();
  settleRest();
  const plan = assemble(true);
  await io.store(plan, true);
  await Promise.all(runs);

  const order = [...new Set([...outlineNames, ...parsePlan(plan).keys()])];
  const outcomes = order.map((feature) => {
    const result = results.get(feature);
    if (result) return `${feature}: ${result.text}`;
    return `${feature}: not started: a dependency was not delivered.`;
  });
  const delivered = order.flatMap((feature) => {
    const result = results.get(feature);
    return result?.delivered && result.branch && result.sha ? [`${feature}: ${result.branch} ${result.sha}`] : [];
  });
  const deliveredFeatures = order.flatMap((feature) => {
    const result = results.get(feature);
    return result?.delivered && result.branch && result.sha ? [{ feature, branch: result.branch, sha: result.sha }] : [];
  });
  let finalIntegration = 'none';
  if (io.integrate && deliveredFeatures.length) {
    try {
      finalIntegration = await io.integrate(deliveredFeatures);
    } catch (error) {
      finalIntegration = `Final integration failed, not the code: ${error}`;
    }
  }
  const blockedLines = order.filter((feature) => blocked.has(feature)).map((feature) => `${feature}: blocked by ${blocked.get(feature)}`);
  return [
    `Outcomes:\n${outcomes.join('\n\n') || 'The plan names no feature.'}`,
    `Delivered (branch and commit):\n${delivered.join('\n') || 'none'}`,
    `Blocked:\n${blockedLines.join('\n') || 'none'}`,
    `Final integration:\n${finalIntegration}`,
    `Assumptions:\n${planSection(plan, 'assumptions') ?? 'none'}`,
    `Too large:\n${planSection(plan, 'too large') ?? 'none'}`,
  ].join('\n\n');
}
