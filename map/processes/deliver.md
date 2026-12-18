---
type: process
status: verified
verified: 2026-12-16
commit: 970dabb
consumes: [../objects/roles/judge.md, ../objects/roles/integrator.md, ../objects/runtime/sandbox.md]
produces: [../objects/roles/orchestrator.md]
---

# deliver

A pushed feature branch is judged in a sandbox, merged onto integration, built, promoted, and judged again on the built tip.

## Input → Movement → Output

A pushed commit on a feature branch and its brief's scenario set go to the orchestrator's `check`, which starts a sandbox on the commit and asks the judge for a verdict. On a pass the orchestrator merges the commit onto integration through the integrator, builds and promotes the result, and has the judge check every merged feature on the built tip. The output is a `Delivered` or `Not delivered` outcome per feature and the integration text.

## Why this shape

A feature that fails its scenarios must not reach integration, so the judge runs before the merge. A merge conflict or a failed build sends the feature back to its coder instead of promoting a broken tip, so integration only holds built tips.

## Steps

1. `agent/orchestrator.ts:370-374` (`check`) starts a sandbox with `withSandbox` (`:405-416`, `POST /sandboxes` at `:613` through `runSandbox`) and calls `judgeAndRebuild` (`:453-461`).
2. `agent/orchestrator.ts:663-665` (`askJudge`) posts to `/verdicts` on the judge.
3. `agent/judge.ts:71-86` (`handle`) loads the scenarios (`readScenarios`, `:315-324`), refuses an empty set with 422 (`:78`), waits for the sandbox, and judges through `judgeScenarios` (`:98-116`).
4. `agent/judge.ts:300-304` (`outcomeOf`) maps each scenario to pass, fail or unsure against `CONFIDENCE_FLOOR` (`agent/judge.ts:21`, default `0.7`).
5. `agent/orchestrator.ts:376-387` maps the verdict: unsure with a person available becomes `undecided` (`:377`), pass goes on to inspection (`:380`), and failed scenarios become feedback (`:387`).
6. `agent/orchestrator.ts:537-555` (`integrate`, `merge`) posts to `/merges` through `integrateOne` (`:558-583`, `POST /merges` at `:563`), one integration at a time (`oneIntegrationAtATime`, `:731`).
7. `agent/integrator.ts:51-62` routes `/merges`. `agent/integrator.ts:83-109` (`mergeFeature`) checks ancestry (`:86`), merges with `--no-ff` (`:90`), aborts on conflict (`:91-96`), and checks the skeleton (`:101-104`).
8. `agent/orchestrator.ts:572-583` returns rework on a conflict (`:572`) or a build failure of the merged candidate (`:575`). It posts `/promotions` (`:577`, `agent/integrator.ts:73-78`) and retries the merge when a promotion is refused, up to `MERGE_ATTEMPTS` (`:560`).
9. `agent/orchestrator.ts:685-718` (`judgeIntegration`, `onFreshApps`) builds the tip once and judges every merged feature at once, each on its own fresh app of that build; end-to-end journeys do the same per wave (`judgeJourneys`, `:733-746`).
10. `agent/orchestrator.ts:225-262` (`deliverOne`, `integrateDelivery`) runs the feature and merges it, with one conflict rework at `:240-250`.

## If you change this

- **Hits:** the judge's `CONFIDENCE_FLOOR` (`agent/judge.ts:21`) and `outcomeOf` (`:300-304`), `MAX_ROUNDS` (`agent/orchestrator.ts:24`), `MERGE_ATTEMPTS` (`:27`), the merge order in `agent/integrator.ts:83-109`, the scenario format `agent/judge.ts:326-332`.
- **Does not hit:** the review types and verdicts, the browser inspection, the coder's push gate.

## Surfaces

| Surface | Role |
|---------|------|
| `agent/orchestrator.ts` | Runs the checks, merges, builds, promotes, judges the built tip |
| `agent/judge.ts` | Judges scenarios against a sandbox address |
| `agent/integrator.ts` | Merges, checks the skeleton, promotes the integration build |
| Sandboxes (launcher) | The built app the judge and inspection talk to |

## See

- Objects: [judge](../objects/roles/judge.md), [integrator](../objects/roles/integrator.md), [sandbox](../objects/runtime/sandbox.md), [orchestrator](../objects/roles/orchestrator.md)
- Source: `agent/orchestrator.ts`
