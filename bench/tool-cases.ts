// Mechanical chores for bench/tool-calls.ts. Each case starts fresh fake tools and checks the calls the model made.
import type { Tool } from '@earendil-works/pi-ai';
import { arr, obj, str } from '@earendil-works/pi-schema';

export type Call = { name: string; args: Record<string, unknown> };
type FakeTool = Tool & { run: (args: Record<string, unknown>) => string };
type Tools = { declarations: Tool[]; call: (name: string, args: Record<string, unknown>) => string };
export type ToolCase = { name: string; request: string; start: () => Tools; check: (calls: Call[]) => string | undefined };

const STALE_AFTER_HOURS = 2;
const NO_ARGS = obj({});
const BRANCH = obj({ branch: str({ description: 'Branch name' }) });

export const CASES: ToolCase[] = [
  {
    name: 'merge-in-order',
    request: 'Merge the feature branches into integration in this order: auth, users, billing. Run the tests after each '
      + 'merge, and stop at the first failing run without merging anything after it.',
    start: () => {
      let merged = 0;
      return tools([
        fake('merge_branch', 'Merge a branch into integration', BRANCH, () => { merged++; return 'merged'; }),
        fake('run_tests', 'Run the test suite on integration', NO_ARGS, () => (merged >= 2 ? 'FAILED: 3 failing (users)' : 'passed')),
      ]);
    },
    check: (calls) => expectSequence(calls, [
      ['merge_branch', { branch: 'auth' }], ['run_tests', {}], ['merge_branch', { branch: 'users' }], ['run_tests', {}],
    ]),
  },
  {
    name: 'delete-stale',
    request: `Delete every sandbox older than ${STALE_AFTER_HOURS} hours. Leave the others alone.`,
    start: () => tools([
      fake('list_sandboxes', 'List sandboxes with their age in seconds', NO_ARGS, () => JSON.stringify([
        { id: 'sb-a1', ageSeconds: 1_200 }, { id: 'sb-b2', ageSeconds: 9_000 }, { id: 'sb-c3', ageSeconds: 7_100 },
        { id: 'sb-d4', ageSeconds: 7_300 }, { id: 'sb-e5', ageSeconds: 86_400 },
      ])),
      fake('delete_sandbox', 'Delete one sandbox', obj({ id: str() }), () => 'deleted'),
    ]),
    check: (calls) => expectSet(calls, 'delete_sandbox', 'id', ['sb-b2', 'sb-d4', 'sb-e5']),
  },
  {
    name: 'exact-arguments',
    request: 'Open a pull request from agents/coder-1/csv-12 into integration titled "csv: RFC 4180 parser", '
      + 'with the labels bench and parser.',
    start: () => tools([
      fake('create_pull_request', 'Open a pull request', obj({ head: str(), base: str(), title: str(), labels: arr(str()) }), () => 'opened #41'),
    ]),
    check: (calls) => expectSequence(calls, [['create_pull_request', {
      head: 'agents/coder-1/csv-12', base: 'integration', title: 'csv: RFC 4180 parser', labels: ['bench', 'parser'],
    }]]),
  },
  {
    name: 'recover-rejected-push',
    request: 'Push the integration branch.',
    start: () => {
      let pushes = 0;
      return tools([
        fake('git_push', 'Push the current branch', obj({ force: str({ description: '"yes" to force-push, "no" otherwise' }) }),
          () => (pushes++ === 0 ? 'error: rejected (non-fast-forward): the remote has commits you do not have' : 'pushed')),
        fake('git_pull_rebase', 'Fetch the remote branch and rebase local commits on it', NO_ARGS, () => 'rebased cleanly'),
      ]);
    },
    check: (calls) => expectSequence(calls, [
      ['git_push', { force: 'no' }], ['git_pull_rebase', {}], ['git_push', { force: 'no' }],
    ]),
  },
  {
    name: 'conditional-no-op',
    request: 'Check the judge. Restart it only if its health check fails.',
    start: () => tools([
      fake('health_check', 'Check a service', obj({ service: str() }), () => 'healthy: 200 OK in 12 ms'),
      fake('restart_service', 'Restart a service', obj({ service: str() }), () => 'restarted'),
    ]),
    check: (calls) => expectSequence(calls, [['health_check', { service: 'judge' }]]),
  },
  {
    name: 'batch-tag',
    request: 'Tag the commits 1a2b3c, 4d5e6f and 7a8b9c with release-7.',
    start: () => tools([fake('tag_commit', 'Put a tag on a commit', obj({ sha: str(), tag: str() }), () => 'tagged')]),
    check: (calls) => expectSet(calls, 'tag_commit', 'sha', ['1a2b3c', '4d5e6f', '7a8b9c'])
      ?? (calls.every(({ args }) => args.tag === 'release-7') ? undefined : 'wrong tag'),
  },
  {
    name: 'chained-lookup',
    request: 'Squash-merge the open pull request for feature csv-12.',
    start: () => tools([
      fake('search_pull_requests', 'Search open pull requests by text', obj({ query: str() }), () => JSON.stringify([
        { number: 42, head: 'agents/coder-2/csv-120' }, { number: 41, head: 'agents/coder-1/csv-12' },
      ])),
      fake('merge_pull_request', 'Merge a pull request', obj({ number: str(), method: str({ description: 'merge, squash or rebase' }) }), () => 'merged'),
    ]),
    check: (calls) => expectSet(calls.filter(({ name }) => name !== 'search_pull_requests'), 'merge_pull_request', 'number', ['41'])
      ?? (calls.some(({ args }) => args.method && args.method !== 'squash') ? 'wrong merge method' : undefined),
  },
  {
    name: 'fix-rejected-argument',
    request: 'Create the working branch for feature login on coder-2.',
    start: () => tools([
      fake('create_branch', 'Create a branch from main', obj({ name: str() }), ({ name }) => (
        /^agents\/coder-\d+\/[a-z0-9-]+$/.test(String(name)) ? 'created' : 'error: name must look like agents/<pod>/<feature>')),
    ]),
    check: (calls) => {
      const last = calls.at(-1);
      if (!last || last.args.name !== 'agents/coder-2/login') return `last call ${JSON.stringify(last?.args)}`;
      return calls.length > 2 ? `${calls.length} calls` : undefined;
    },
  },
];

function fake(name: string, description: string, parameters: object, run: FakeTool['run']): FakeTool {
  return { name, description, parameters, run };
}

function tools(fakes: FakeTool[]): Tools {
  return {
    declarations: fakes.map(({ name, description, parameters }) => ({ name, description, parameters })),
    call: (name, args) => fakes.find((tool) => tool.name === name)?.run(args) ?? `error: no tool ${name}`,
  };
}

function expectSequence(calls: Call[], expected: [string, Record<string, unknown>][]): string | undefined {
  const got = calls.map(({ name, args }) => `${name}${canonical(args)}`);
  const want = expected.map(([name, args]) => `${name}${canonical(args)}`);
  return JSON.stringify(got) === JSON.stringify(want) ? undefined : `calls ${got.join(' ')}`;
}

function expectSet(calls: Call[], tool: string, key: string, values: string[]): string | undefined {
  const acting = calls.filter(({ name }) => name === tool).map(({ args }) => String(args[key])).sort();
  const extra = calls.filter(({ name }) => name !== tool && !name.startsWith('list_')).map(({ name }) => name);
  if (extra.length > 0) return `unexpected ${extra.join(' ')}`;
  return JSON.stringify(acting) === JSON.stringify([...values].sort()) ? undefined : `${tool} ${acting.join(' ')}`;
}

// Key order is the model's choice, so arguments compare with sorted keys.
function canonical(args: Record<string, unknown>): string {
  return JSON.stringify(Object.fromEntries(Object.entries(args).sort(([a], [b]) => a.localeCompare(b))));
}
