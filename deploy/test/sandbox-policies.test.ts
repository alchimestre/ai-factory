import assert from 'node:assert/strict';
import { test } from 'node:test';
import { sandboxPolicies } from '../sandbox-policies.ts';

type Role = { kind: string; rules: { resources: string[]; verbs: string[] }[] };

// The launcher reads a browser Job's output from its pod log; without this rule every inspection fails with a 403.
test('the launcher may read pod logs in the sandbox namespace', () => {
  const role = sandboxPolicies('factory', 'factory-sandboxes', 'open').find((object) => (object as Role).kind === 'Role') as Role;
  const readsLogs = role.rules.some((rule) => rule.resources.includes('pods/log') && rule.verbs.includes('get'));
  assert.ok(readsLogs);
});
