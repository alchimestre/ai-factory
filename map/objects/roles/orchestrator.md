---
type: object
cluster: roles
universe: live
status: verified
verified: 2026-12-16
commit: 970dabb
entity: agent/orchestrator.ts
---

# orchestrator

The orchestrator role (`agent/orchestrator.ts`, prompt `agent/prompts/orchestrator.md`) runs one `deliver_plan` per run: it asks the planner for a plan, delivers each brief through the coders, merges the results through the integrator and returns the report.

## Why this shape

The model makes one call, `deliver_plan`; the round loop, redelivery and merge order run in code (`agent/orchestrator.ts:303`, `:142`, `:191-207`). The planner talks only to the orchestrator, and a coder receives only the brief the orchestrator stores for its feature (`agent/orchestrator.ts:160-169`, `agent/brief.ts:102`).

## Shape

- `deliver_plan` takes no arguments. `fillSpecification` fills `specification` from the first user message (`agent/orchestrator.ts:187`, `:669-673`); without one the call is blocked (`NO_SPECIFICATION`, :672).
- One call per run: a second returns `deliver_plan already ran in this run` (`agent/orchestrator.ts:142`).
- The planner gets the planner notes, the specification and `Plan id: <run>` (`agent/orchestrator.ts:146-147`). Its sections return on `POST /plan/brief`, `/plan/skeleton`, `/plan/design-requested` (`agent/agent.ts:101-103`) and resolve the waiting promises (`agent/orchestrator.ts:150-157`).
- `deliverOne` (`agent/orchestrator.ts:225`) runs `Factory.deliver`, then merges the branch (`integrateDelivery`, :258-262). A merge conflict gets one rework round (:236-243).
- Coder rounds stop at `MAX_ROUNDS = 3` (`agent/orchestrator.ts:24`, :303).
- A feature whose failure was the factory's, not the code's, is delivered once more and then integrated (`redeliverFactoryFailures`, :191-207).
- Integrator calls: `POST /skeleton/candidates`, whose candidate is then built in a sandbox (`checkSkeleton`, `agent/orchestrator.ts:527-535`; a build still running after `SKELETON_CHECK_MS` is answered as a hang), `POST /skeleton` (:521-524), `POST /merges` up to `MERGE_ATTEMPTS = 3` times (:563), `POST /promotions` (:588). One merge, build and promotion runs at a time across all runs (`oneIntegrationAtATime`, :731), so a candidate does not go stale while another is promoted. A 409 on a merge becomes a coder rework (:565-568).
- `noteLessons` is started without `await` (:233, :246), so it cannot delay or fail a feature.
- `consult_advisor` is added to this role when `ADVISOR_MODEL` is set (`agent/agent.ts:55`). The prompt does not name it.

Held by code: one `deliver_plan` per run, the specification source, the round cap, one redelivery, one rework per merge conflict, the merge attempt cap.
Prose only: quoting untrusted text in the report; never claiming a feature done; reporting the tool's output without additions.

Citations: `agent/orchestrator.ts:24-27,142,146-148,160-171,187,191-207,225-262,303,515-571,669-673`

## Connected to

- **owns:** the `deliver_plan` wiring and the `Factory` class that runs coder rounds and integrator calls (`agent/orchestrator.ts:267`).
- **owned-by:** the operator, which sends the specification (`agent/operator.ts`; `deploy/roles.ts:67` lists `operator,planner` as callers).
- **joins:** the planner (`agent/planner.ts`, through `deliverPlan` in `agent/deliver-plan.ts:40`), the integrator (`agent/integrator.ts`), the coder, reviewer and judge (URLs in `deploy/roles.ts:67-73`), the advisor (`agent/advisor.ts`).
- **looks-like-but-is-not:** the `advisory` review mode (`agent/orchestrator.ts:336`, `reviewMerge !== 'advisory'`), which is a review setting and not the advisor. `agent/deliver-plan.ts` holds the planner-run loop; this file only wires it.

## If you change this

- **Hits:** `agent/orchestrator.ts` is imported by `agent/agent.ts:21` and by `agent/test/orchestrator.*.test.ts`, `deliver-plan.specification.test.ts`, `deliver-plan.final.test.ts`. `deliverPlan`'s `PlanDeps` shape hits the call at `agent/orchestrator.ts:148-176`. `storePlan`, `briefFor` in `agent/brief.ts` are used at `agent/orchestrator.ts:17`, `:170`, `:193`. The integrator routes `/skeleton`, `/merges`, `/promotions` are called at `agent/orchestrator.ts:516`, `:546`, `:571`. The tool name `deliver_plan` is named in `agent/prompts/orchestrator.md:9`.
- **Does not hit:** the planner's tools (the orchestrator only receives and posts their text); `agent/advisor.ts` (installed separately by `agent/agent.ts:55`); the reviewer's prompts.

## Surfaces

| Surface | Role |
|---|---|
| operator | writes: sends the specification as an A2A task; reads the report |
| planner | writes: receives the plan request; posts sections back on `/plan/*` |
| coder | reads: receives briefs; writes: pushes feature branches |
| integrator | writes: `POST /skeleton/candidates`, `/skeleton`, `/merges`, `/promotions` |
| judge, reviewer | reads: receives each delivery for checking and review |

## See

- Source: `agent/orchestrator.ts`
- Prompt: `agent/prompts/orchestrator.md`
- Related: [planner](planner.md), [integrator](integrator.md), [operator](operator.md), [advisor](advisor.md), [coder](coder.md), [judge](judge.md), [reviewer](reviewer.md)
