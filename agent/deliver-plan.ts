import { briefFor } from './brief.ts';
import { completeSections, dependenciesOf, parsePlan, planSection, planSkeleton } from './plan.ts';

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
};
type Verdict = 'ok' | 'bad' | 'absent';
type Slot = { promise: Promise<Verdict>; settle: (verdict: Verdict) => void };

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

  const slot = (name: string): Slot => {
    let found = slots.get(name);
    if (!found) {
      let settle: (verdict: Verdict) => void = () => undefined;
      const promise = new Promise<Verdict>((resolve) => (settle = resolve));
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

  // Starts every feature whose brief is complete and not yet started.
  const launch = () => {
    const plan = assemble(ended);
    const briefs = parsePlan(plan, !growing());
    const skeleton = planSkeleton(plan, !growing());
    for (const [feature, raw] of briefs) {
      if (started.has(feature)) continue;
      const stored = briefFor(briefs, feature, skeleton);
      // The skeleton section follows the features: until the reply ends, a brief that relies on it waits.
      if ('error' in stored && !ended) continue;
      started.add(feature);
      const needs = dependenciesOf(raw);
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

  const unsubscribe = io.subscribe?.((heading, body) => {
    const key = heading.toLowerCase();
    if (ended || published.has(key)) return;
    published.set(key, body);
    launch();
  });
  try {
    for await (const chunk of io.chunks) {
      text += chunk;
      launch();
    }
  } catch (error) {
    unsubscribe?.();
    settleRest();
    if (started.size) await (published.size ? io.store(assemble(false), true) : io.store(text, false));
    await Promise.all(runs);
    throw error;
  }
  unsubscribe?.();
  ended = true;
  launch();
  settleRest();
  const plan = assemble(true);
  await io.store(plan, true);
  await Promise.all(runs);

  const order = [...parsePlan(plan).keys()];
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
