import assert from 'node:assert/strict';
import { test } from 'node:test';
import { NPM_CACHE_PORT, sandboxPolicies } from '../sandbox-policies.ts';
import { APP_PORT, DNS_PORT, KUBE_DNS_PEER, npmCachePeer, observerPolicy, RENDER_LABEL, RENDER_PORT } from '../../launcher/sandbox.ts';

type Role = { kind: string; rules: { resources: string[]; verbs: string[] }[] };
type Policy = {
  metadata: { name: string };
  spec: { podSelector: { matchLabels: Record<string, string> }; policyTypes: string[]; egress?: { to: object[]; ports: { port: number }[] }[]; ingress?: { from: object[]; ports: { port: number }[] }[] };
};

// The launcher reads a browser Job's output from its pod log; without this rule every inspection fails with a 403.
test('the launcher may read pod logs in the sandbox namespace', () => {
  const role = sandboxPolicies('factory', 'factory-sandboxes', 'open').find((object) => (object as Role).kind === 'Role') as Role;
  const readsLogs = role.rules.some((rule) => rule.resources.includes('pods/log') && rule.verbs.includes('get'));
  assert.ok(readsLogs);
});

test('render ingress is allowed only from the selector that admits the judge to the app port', () => {
  const { ingress } = (observerPolicy('sb', 'judge-0', 'agents', true) as Policy).spec;
  assert.equal(ingress?.length, 1);
  assert.deepEqual(ingress?.[0].ports.map((entry) => entry.port), [APP_PORT, RENDER_PORT]);
  assert.deepEqual(ingress?.[0].from, (observerPolicy('sb', 'judge-0', 'agents') as Policy).spec.ingress?.[0].from);
});

test('without render the judge policy admits the app port alone', () => {
  const { ingress } = (observerPolicy('sb', 'judge-0', 'agents') as Policy).spec;
  assert.deepEqual(ingress?.[0].ports.map((entry) => entry.port), [APP_PORT]);
});

test('renderer egress reaches DNS and the npm cache and nothing else; the app is on loopback in the same pod', () => {
  const policy = sandboxPolicies('agents', 'sandboxes', 'open').find((object) => (object as Policy).metadata?.name === 'render-egress') as Policy;
  assert.deepEqual(policy.spec.podSelector.matchLabels, { phase: 'run', [RENDER_LABEL]: 'true' });
  assert.deepEqual(policy.spec.policyTypes, ['Egress']);
  const rules = policy.spec.egress ?? [];
  assert.equal(rules.length, 2);
  assert.deepEqual(rules[0].to, [KUBE_DNS_PEER]);
  assert.deepEqual(rules[0].ports.map((entry) => entry.port), [DNS_PORT, DNS_PORT]);
  assert.deepEqual(rules[1].to, [npmCachePeer('agents')]);
  assert.deepEqual(rules[1].ports.map((entry) => entry.port), [NPM_CACHE_PORT]);
});
