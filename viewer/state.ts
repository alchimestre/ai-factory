// What the agents' log lines say is happening in one factory. The line shapes come from agent/telemetry.ts and agent/service.ts.
export type Call = { id: string; from: string; to: string; what: string; since: string };
export type Activity = { text: string; time: string; model?: string };
export type FeatureOutcome = { feature: string; passed: boolean; time: string; text: string; branch?: string; sha?: string };
// `features` holds the outcomes of the latest run, `run`, oldest first.
export type FactoryActivity = { calls: Call[]; activity: Record<string, Activity>; features: FeatureOutcome[]; run?: string };
export type Pulse = { pod: string; from?: string; to?: string };

type Line = {
  time?: string;
  component?: string;
  event?: string;
  id?: string;
  to?: string;
  what?: string;
  caller?: string;
  role?: string;
  model?: string;
  tool?: string;
  feature?: string;
  run?: string;
  passed?: boolean;
  text?: string;
  branch?: string;
  sha?: string;
};

const ADVISOR = 'advisor';
const FORGEJO = 'forgejo-0';
const REMOTE_GIT_TOOLS = new Set(['git_checkout', 'git_merge', 'git_push']);

// Folds one log line of `pod` into the factory's activity. Returns what to flash: the pod, and a connection if the line shows one.
export function applyLine(factory: FactoryActivity, pod: string, text: string): Pulse | undefined {
  const line = parsed(text);
  if (!line?.event) return undefined;
  if (line.event === 'calling' && line.id && line.to) {
    factory.calls.push({ id: line.id, from: pod, to: line.to, what: line.what ?? '', since: line.time ?? '' });
    return undefined;
  }
  if (line.event === 'called') {
    factory.calls = factory.calls.filter((call) => call.id !== line.id);
    return undefined;
  }
  if (line.event === 'started') dropCallsFrom(factory, pod);
  if (line.event === 'feature settled') settleFeature(factory, line);
  const ownModel = line.component === 'llm' && line.role === roleOf(pod);
  factory.activity[pod] = { text: described(line), time: line.time ?? '', model: ownModel ? line.model : factory.activity[pod]?.model };
  return { pod, ...connectionOf(pod, line) };
}

// A restarted pod never logs the end of the calls it had open.
export function dropCallsFrom(factory: FactoryActivity, pod: string): void {
  factory.calls = factory.calls.filter((call) => call.from !== pod);
}

function settleFeature(factory: FactoryActivity, line: Line): void {
  const { feature, passed } = line;
  if (!feature || typeof passed !== 'boolean') return;
  if (line.run !== factory.run) Object.assign(factory, { run: line.run, features: [] });
  const outcome = { feature, passed, time: line.time ?? '', text: line.text ?? '', branch: line.branch, sha: line.sha };
  factory.features = [...factory.features.filter((settled) => settled.feature !== feature), outcome];
}

export function roleOf(pod: string): string {
  return pod.replace(/-\d+$/, '');
}

function parsed(text: string): Line | undefined {
  try {
    const value: unknown = JSON.parse(text);
    return typeof value === 'object' && value !== null ? value : undefined;
  } catch {
    return undefined;
  }
}

function described(line: Line): string {
  if (line.component === 'llm') return line.role === ADVISOR ? 'advisor call' : 'model call';
  if (line.component === 'tool') return line.tool ?? 'tool';
  return line.feature ? `${line.event} ${line.feature}` : line.event ?? '';
}

function connectionOf(pod: string, line: Line): { from: string; to: string } | undefined {
  if (line.caller) return { from: line.caller, to: pod };
  if (line.component === 'llm' && line.role === ADVISOR) return { from: pod, to: ADVISOR };
  if (line.component === 'tool' && REMOTE_GIT_TOOLS.has(line.tool ?? '')) return { from: pod, to: FORGEJO };
  return undefined;
}
