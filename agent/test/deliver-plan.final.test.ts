import assert from 'node:assert/strict';
import { test } from 'node:test';
import { deliverPlan, type FeatureResult } from '../deliver-plan.ts';
import { runFinalIntegration } from '../orchestrator.ts';
import type { ReviewOutcome } from '../reviews.ts';

const plan = '## alpha\nObjective A.\nDepends on: none\n\n## beta\nObjective B.\nDepends on: none\n\n## gamma\nObjective C.\nDepends on: none\n\n## Assumptions\n- one\n\n## Too large\n- big: and\n';

const delivery = (feature: string): FeatureResult => feature === 'gamma'
  ? { text: 'Not delivered: gamma', isError: false, delivered: false, integrated: false }
  : { text: `Delivered ${feature}`, isError: false, delivered: true, integrated: true, branch: `agents/coder-0/${feature}`, sha: 'a'.repeat(40) };

function setup(integrate: (features: { feature: string }[]) => Promise<{ text: string }>) {
  const events: string[] = [];
  const reviews = new Map<string, Promise<ReviewOutcome>>([['alpha', Promise.resolve({ ran: true, approved: true, findings: [{ blocking: false, text: 'nit in alpha' }] })]]);
  const io = {
    designRequested: () => false,
    reply: Promise.resolve(plan),
    deliver: async (feature: string) => {
      await new Promise((resolve) => setTimeout(resolve, feature === 'alpha' ? 30 : 1));
      events.push(`settled ${feature}`);
      return delivery(feature);
    },
    store: async () => {},
    integrate: (features: { feature: string; branch: string; sha: string }[]) =>
      runFinalIntegration(features, { factory: { integrate: async (list) => { events.push('judge'); return { ...(await integrate(list)), rework: {} }; } }, reviews, reviewWaitMs: 100 }),
  };
  return { io, events };
}

test('deliver_plan re-judges each delivered feature once every delivery settled, and not a failed one', async () => {
  const judged: string[][] = [];
  const { io, events } = setup(async (list) => {
    judged.push(list.map((item) => item.feature));
    return { text: 'judge: alpha pass, beta pass' };
  });
  const text = await deliverPlan(io);
  assert.deepEqual(judged, [['alpha', 'beta']]);
  assert.equal(events.indexOf('judge'), 3);
  assert.match(text, /Final integration:\njudge: alpha pass, beta pass/);
  assert.match(text, /alpha: approved; findings: nit in alpha/);
  assert.match(text, /Delivered \(branch and commit\):/);
});

test('a throwing final integration still returns the per-feature results with the error recorded', async () => {
  const { io } = setup(async () => {
    throw new Error('judge down');
  });
  const text = await deliverPlan(io);
  assert.match(text, /alpha: Delivered alpha/);
  assert.match(text, /Final integration:\nFinal integration failed, not the code: Error: judge down/);
});
