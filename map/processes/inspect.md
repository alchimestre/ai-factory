---
type: process
status: verified
verified: 2026-12-16
commit: 970dabb
consumes: [../objects/runtime/sandbox.md, ../objects/runtime/launcher.md, ../objects/runtime/browser-inspection.md]
produces: [../objects/runtime/evidence.md, ../objects/roles/reviewer.md]
---

# inspect

A passing sandbox's pages are screenshotted and checked with axe-core in a headless browser, and blocking accessibility violations go back to the coder.

## Input → Movement → Output

When the judge passes a sandbox and the brief names a ui or ux review, the orchestrator posts the brief's pages to the launcher's `/sandboxes/<id>/inspections` endpoint. The launcher runs a browser Job beside the app, which screenshots each page and runs axe-core, and the orchestrator reads the violations. The output is the evidence that the ui and ux reviewers receive, or, when a critical or serious violation is present, feedback that names each one for the coder's next round.

## Why this shape

An inspection that fails is logged and skipped, so the accessibility check never blocks a delivery on its own infrastructure error (`agent/orchestrator.ts:430-432`). The browser has its own budget, 60 seconds after a 120-second install, so a slow page stops the Job rather than holding the round (`launcher/inspection.ts:7-9`).

## Steps

1. `agent/orchestrator.ts:420-426` (`inspect`) returns nothing unless the brief names ui or ux (`parseReviews`). It skips when the app served no request (`serving`, `:436-439`).
2. `agent/orchestrator.ts:428-429` posts `{ paths: parsePages(brief) }` to `/sandboxes/<id>/inspections` on the launcher.
3. `launcher/launcher.ts:77` and `launcher/docker.ts:80-83` route the POST to `inspectReply`.
4. `launcher/inspection.ts:47-53` (`parsePaths`) caps the pages at `MAX_PATHS` (`:12`) and requires each to start with `/`.
5. `launcher/browser-job.ts:38-53` creates the browser Job and its egress policy, deleted after the run.
6. `launcher/inspection.ts:77-107` (`SCRIPT`) loads each page (`:92`), screenshots it (`:93`), runs `axe.run` (`:95`), and prints the violations as JSON (`:99`). `launcher/inspection.ts:114-117` (`browserCommand`) installs `playwright` and `axe-core` at the pinned versions first.
7. `agent/evidence.ts:37-44` (`blockingViolations`) keeps the impacts in `BLOCKING_IMPACTS` (`critical`, `serious`). `agent/orchestrator.ts:382-383` turns them into feedback.
8. `agent/reviewer.ts:301-308` gives the evidence only to the ui and ux reviews.

## If you change this

- **Hits:** `BLOCKING_IMPACTS` (`agent/evidence.ts:37`) decides which violations send a coder back. `INSPECTION_DEADLINE_MS` and `MAX_PATHS` (`launcher/inspection.ts:7`, `:12`) bound the run. The axe-core pin (`AXE_CORE_VERSION`, `:14`) and the browser image tag (`:5`) set what is checked.
- **Does not hit:** the acceptance judge's verdict, the build and fetch Jobs, the code and safety review types.

## Surfaces

| Surface | Role |
|---------|------|
| `agent/orchestrator.ts` | Decides when to inspect, turns violations into feedback |
| `launcher/launcher.ts`, `launcher/docker.ts` | Route the inspection request to the sandbox |
| `launcher/browser-job.ts` | Creates the browser Job and its network policy |
| `launcher/inspection.ts` | The browser script and its budgets |

## See

- Objects: [sandbox](../objects/runtime/sandbox.md), [launcher](../objects/runtime/launcher.md), [browser-inspection](../objects/runtime/browser-inspection.md), [evidence](../objects/runtime/evidence.md), [reviewer](../objects/roles/reviewer.md)
- Source: `launcher/inspection.ts`
