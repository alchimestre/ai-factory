---
type: object
cluster: roles
universe: live
status: verified
verified: 2026-12-16
commit: 970dabb
entity: agent/planner.ts
---

# planner

The planner role (`agent/planner.ts`, prompt `agent/prompts/planner.md`) turns a specification into an Outline, one validated brief per feature, an optional shared skeleton and a closing reply; it never writes code or delivers.

## Why this shape

The planner only posts text to the orchestrator over `/plan/*` routes (`agent/agent.ts:101-103`). Each tool checks its fields before it posts (`agent/planner.ts:121-122`, `agent/brief.ts:57`), and the orchestrator rebuilds the coder's brief from its stored plan (`agent/brief.ts:102-111`). A coder never receives text the planner wrote directly.

## Shape

- Tools: `publish_brief` (`agent/planner.ts:91`), `publish_skeleton` (:108), `write_brief` (:133), `finish_plan` (:168). `request_design` (:230) is added only when a designer exists (:193 without, :253 with).
- Designer rules in the prompt sit between `<!-- designer -->` markers; `plannerInstructions` removes them unless `DESIGNER_URL` is set (`agent/planner.ts:40-43`, `agent/agent.ts:110`).
- `write_brief` refuses a `dependsOn` that differs from the Outline entry for the feature (`agent/planner.ts:157-158`).
- `write_brief` limits: acceptance at most 5 (`agent/planner.ts:140`, `agent/brief.ts:61-62`); scope `XS|S|M|L` (`agent/brief.ts:46`, `agent/planner.ts:144`); reviews from `code, ux, ui, safety`, none repeated (`agent/brief.ts:69-70`); at most 5 pages, each starting with `/` (`agent/brief.ts:72-73`); a port other than 8080 is refused (`agent/brief.ts:91-93`), and the language extension's `brief` gate refuses its own patterns (Node: a start command).
- `publish_skeleton`: at most 10 files (`agent/skeleton.ts:2`, `agent/planner.ts:115`); file contents are checked by the language extension's `skeletonFile` gate (Node: `server.js` must contain `8080`, and `package.json` needs `scripts.test` and no `scripts.start`; `extensions/node/tools/gates.ts`). A second skeleton in one plan is refused (`agent/publish-brief.ts:84-85`).
- `publish_brief` refuses `Assumptions` and `Too large` until the `Outline` has been published (`agent/publish-brief.ts:28`, `:68`).
- `request_design` records the request (`agent/publish-brief.ts:31-40`); a repeat answers `already requested` (`agent/planner.ts:240`).

Held by code: every limit above, the Outline gate, one skeleton per plan, one design request, and the designer block switch.
Prose only: feature ordering and wave rules; no `dependsOn` between features that share shared files; no feature routes in the skeleton; "skipped when the repository already has `server.js`" (no code checks the repository; the integrator reports existing paths as `unchanged`, `agent/integrator.ts:123`); the loader's behaviour (code checks only the string `8080`); copying routes and status codes verbatim; the simplest-reading rule for open contracts; the untrusted-text clause.

Citations: `agent/planner.ts:40-43`, `agent/brief.ts:57-111`, `agent/skeleton.ts:31-41`, `agent/publish-brief.ts:28-40,68,84-85`, `agent/agent.ts:101-110`

## Connected to

- **owns:** the planner's tool surface and brief field checks (`agent/planner.ts`, `agent/brief.ts:57-86`).
- **owned-by:** the orchestrator, which stores the plan (`agent/brief.ts:8`, `agent/orchestrator.ts:170`) and delivers the briefs (`agent/deliver-plan.ts:40`).
- **joins:** `agent/publish-brief.ts` (routes and gates), `agent/skeleton.ts` (skeleton checks), `agent/plan.ts` (Outline parser), `agent/designer.ts` (`capDesign`, `DESIGNER_TIMEOUT_MS` imported at `agent/planner.ts:5`).
- **looks-like-but-is-not:** the judge. The planner never writes acceptance scenarios; the prompt says the judge files them under the feature names from the specification (`agent/prompts/planner.md:5`).

## If you change this

- **Hits:** `agent/planner.ts` is imported by `agent/agent.ts:14` and by `agent/test/planner.briefs.test.ts`, `planner.design.test.ts`, `publish-brief.test.ts`, `design-request.test.ts`. `agent/brief.ts` is imported by `planner.ts:4`, `deliver-plan.ts:1`, `orchestrator.ts:17`, and `reviewer.ts:9` (`REVIEW_NAMES`). `agent/skeleton.ts` is imported by `planner.ts:9`, `publish-brief.ts:3`, `integrator.ts:6`, `push-gate.ts:3`, `orchestrator.ts:14`. The `Outline` heading and the tool names are read by `agent/prompts/planner.md`.
- **Does not hit:** the coder's prompt and the brief text it reads (the planner's tools never reach the coder); the reviewer's prompts and findings (`reviewer.ts` imports only `REVIEW_NAMES`); the judge's scenario files.

## Surfaces

| Surface | Role |
|---|---|
| orchestrator | reads: receives sections on `POST /plan/brief`, `/plan/skeleton`, `/plan/design-requested` (`agent/agent.ts:101-103`) |
| coder | none: reads only the brief the orchestrator renders |
| designer | none directly: asked through `request_design` (`agent/planner.ts:230`) |

## See

- Source: `agent/planner.ts`
- Prompt: `agent/prompts/planner.md`
- Related: [orchestrator](orchestrator.md), [integrator](integrator.md), [coder](coder.md), [designer](designer.md), [judge](judge.md)
