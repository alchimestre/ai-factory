---
type: object
cluster: runtime
universe: live
status: verified
entity: agent/evidence.ts
verified: 2026-12-16
commit: 970dabb
---

# evidence

`agent/evidence.ts` defines the inspection evidence of the running app, which is the launcher's browser check output: axe-core violations and one screenshot per page. The ui and ux reviewers receive it as text and images.

## Why this shape

Evidence is inspection data about the app, not a record of a run (`agent/evidence.ts:1`). Violations are always kept; screenshots are the part dropped when the request grows too big, last page first (`fitEvidence`, `:21-26`), so the text that blocks a merge survives the size limit.

## Shape

- Types: `Violation` (`:2`), `Inspection` with `path`, `screenshot` and `violations` (`:4`), and `Evidence` (`:5`). An empty `screenshot` means it was dropped (`:3`).
- `parseEvidence` (`:10-18`) refuses any value that is not `{"inspections": [{"path", "screenshot", "violations"}]}` (refusal text `:11`). The reviewer returns that refusal as HTTP 400 (`agent/reviewer.ts:263-264`).
- `fitEvidence` (`:21-26`) counts the request bytes plus `SLACK_BYTES` = 4 096 (`:7`, `:23`).
- `violationsText` (`:28-35`) writes one block per page: its violations as `id`, impact, node count and help text, or a line saying axe-core found none (`:30-32`). The block opens with the `EVIDENCE:` line that says the screenshots follow in page order (`:34`).
- `blockingViolations` (`:37-44`) keeps axe-core `critical` and `serious` violations only (`BLOCKING_IMPACTS`, `:37`), one line per violation with its page. A `null` impact never blocks.
- `screenshotsOf` (`:46-48`) returns the non-empty screenshots.

Held by code: the shape check, the byte limit, the drop order, the blocking impacts. Held by prose: the `EVIDENCE:` lead-in text the model reads (`:34`).

## Connected to

- **owns:** the inspection evidence shape and its text and size rules.
- **owned-by:** the launcher's inspection answer (`launcher/inspection.ts:1`). `agent/orchestrator.ts:429` posts the inspection request to it.
- **joins:** `agent/reviewer.ts:11` uses `parseEvidence`, `screenshotsOf` and `violationsText`; `agent/orchestrator.ts:10` uses `blockingViolations`, `fitEvidence` and `parseEvidence`.
- **looks-like-but-is-not:** the sandbox's `factory/run` and the coder's tests are not evidence. Evidence is only what the launcher's browser check saw.

## If you change this

- **Hits:** `Violation` and `Inspection` fields feed `violationsText` and `blockingViolations` (`agent/evidence.ts:28-44`). `parseEvidence` refusals reach the reviewer's caller (`agent/reviewer.ts:263-264`). `agent/orchestrator.ts:10` imports all three of `blockingViolations`, `fitEvidence` and `parseEvidence`.
- **Does not hit:** the code and safety reviews: `reviewAll` gives evidence only to ui and ux (`agent/reviewer.ts:301-308`). `agent/judge.ts` does not import this file.

## Surfaces

| Surface | Role |
|---|---|
| `launcher/inspection.ts` | writes the inspection answer |
| `agent/orchestrator.ts` | posts the request, sizes and blocks on violations |
| `agent/reviewer.ts` | parses the evidence; passes text and screenshots to ui and ux |
| ui and ux reviewer models | read the text and screenshots |

## See

- Source: `agent/evidence.ts`
- Related: [reviewer](../roles/reviewer.md), [sandbox](sandbox.md)
