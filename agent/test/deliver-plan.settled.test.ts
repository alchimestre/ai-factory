import assert from 'node:assert/strict';
import { test } from 'node:test';
import { deliverPlan, type FeatureResult } from '../deliver-plan.ts';

const plan = '## alpha\nObjective A.\nDepends on: none\n\n## gamma\nObjective C.\nDepends on: none\n\n## delta\nObjective D.\nDepends on: gamma\n';

test('every planned feature settles once: delivered, failed, or blocked by a failed dependency', async () => {
  const settled: string[] = [];
  await deliverPlan({
    designRequested: () => false,
    chunks: (async function* () { yield plan; })(),
    deliver: async (feature): Promise<FeatureResult> => feature === 'alpha'
      ? { text: 'Delivered alpha', isError: false, delivered: true, integrated: true }
      : { text: `Not delivered: ${feature}`, isError: false, delivered: false, integrated: false },
    store: async () => {},
    settled: (feature, result) => settled.push(`${feature} ${result.delivered && result.integrated} ${result.text}`),
  });
  assert.deepEqual(settled.sort(), ['alpha true Delivered alpha', 'delta false Not started: blocked by gamma.', 'gamma false Not delivered: gamma']);
});
