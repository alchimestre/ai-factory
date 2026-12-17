---
type: process
status: verified
verified: 2026-12-16
commit: 970dabb
consumes: [../objects/roles/planner.md, ../objects/roles/designer.md, ../objects/roles/orchestrator.md]
produces: [../objects/roles/coder.md, ../objects/roles/integrator.md]
---

# plan

A specification becomes one brief per feature, an optional shared skeleton, and a delivered feature set.

## Input → Movement → Output

The specification text from the `deliver_plan` tool goes to the planner as a task with a fresh plan id. The planner publishes an Outline, then one brief per feature and optionally a skeleton, each over HTTP, and the orchestrator starts each feature once its brief and dependencies are ready. The output is one outcome per feature, the delivered branches and commits, the blocked features, and the planner's assumptions, returned as the tool result.

## Why this shape

A feature starts only once its dependencies are delivered and its brief is complete. Otherwise a coder would build against a skeleton or a dependency that does not exist yet. Briefs arrive over HTTP, not in the planner's reply, because a standalone `write_brief` call ends its turn with no text (`agent/orchestrator.ts:161-162`).

## Steps

1. `agent/orchestrator.ts:128-132` defines `deliver_plan`. It calls `deliverPlan` with the brief and outline callbacks at `agent/orchestrator.ts:146-171`.
2. `agent/planner.ts:133` (`write_brief`) and `agent/planner.ts:91`, `:108` (`publish_brief`, `publish_skeleton`) are the planner's tools. `agent/agent.ts:101-102` routes `/plan/brief` and `/plan/skeleton`.
3. `agent/publish-brief.ts:37` looks up the waiting plan. `agent/publish-brief.ts:68-71` records the Outline heading, and `:84` rejects a skeleton published before an Outline.
4. `agent/deliver-plan.ts:179-186` subscribes to the Outline. On Outline, `startBriefs` (`:163-171`) asks for one brief per feature through `requestBrief` (`:142-162`, two attempts at `:144`).
5. `agent/deliver-plan.ts:176-185` builds the skeleton as a candidate first (`checkSkeleton`, `agent/orchestrator.ts:527-535`); a failure answers `publish_skeleton` with 400 and the build log (`agent/publish-brief.ts:88-94`), and a retry is allowed. A skeleton that builds is installed on integration (`installSkeleton`, `agent/orchestrator.ts:521-524`).
6. `agent/deliver-plan.ts:76-98` (`run`) waits for dependencies and then calls `io.deliver` at `:92`. `agent/deliver-plan.ts:112-131` (`launch`) starts each feature whose brief is complete. `agent/deliver-plan.ts:134-139` settles features that never received a brief.
7. `agent/deliver-plan.ts:199-206` waits for the design system only when the plan uses one. `agent/deliver-plan.ts:212-213` stores the final plan, and `agent/deliver-plan.ts:228-234` runs the final integration.
8. `agent/deliver-plan.ts:242-251` builds the report sections returned to the caller.

## If you change this

- **Hits:** the Outline and design headings in `agent/publish-brief.ts:68` and `agent/deliver-plan.ts:179-186`, the parsers `agent/plan.ts:37` and `agent/plan.ts:94`, the planner tool contracts `agent/planner.ts:91-168`, the planner prompt `agent/prompts/planner.md:21`.
- **Does not hit:** the coder's git tools, the push gate, review types after the brief is stored, the judge.

## Surfaces

| Surface | Role |
|---------|------|
| `agent/deliver-plan.ts` | Starts features, waits for briefs, dependencies and the skeleton |
| `agent/publish-brief.ts` | Receives briefs and the skeleton over HTTP, checks Outline order |
| `agent/planner.ts` | Writes the Outline, the briefs and the skeleton |
| `agent/orchestrator.ts` | Hosts `deliver_plan` and the integration callbacks |

## See

- Objects: [planner](../objects/roles/planner.md), [designer](../objects/roles/designer.md), [orchestrator](../objects/roles/orchestrator.md), [integrator](../objects/roles/integrator.md)
- Source: `agent/deliver-plan.ts`
