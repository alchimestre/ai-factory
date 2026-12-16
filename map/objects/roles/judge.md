---
type: object
cluster: roles
universe: live
status: verified
entity: agent/judge.ts
verified: 2026-12-16
commit: 970dabb
---

# judge

`agent/judge.ts` is the acceptance judge: `POST /verdicts` runs one feature's JSON scenarios against a sandbox address, judges each response, and returns an overall `fail`, `unsure` or `pass`. Its classifier instructions are inline in the file (`QUESTION`, `:50-59`); it has no prompt file.

## Why this shape

Each scenario gets a probability from the classifier, and code turns it into `pass`, `fail` or `unsure` against a confidence floor (`agent/judge.ts:300-304`). The floor defaults to 0.7 (`:21`) and must be above 0.5 and below 1, or the judge refuses to start (`:37-43`). A failed request is a `fail` with no model call (`:190`). The reply omits the logged responses for failed scenarios, so the coder sees only the summary (`:97`).

## Shape

- Scenarios are `scenarios/<feature>/*.json` in a scenarios repo. `readScenarios` clones or fetches it, then resets it to `origin/main` (`:315-319`). Calls share the checkout through `scenarioQueue` (`:306-313`).
- `parseScenario` (`:326-332`) requires `behaviour`, `expect` and a `request.path` starting with `/`. No scenarios for a feature is a 422 (`handle`, `:78`).
- Scenarios run in file order, one at a time, carrying cookies forward (`judgeScenarios`, `:98-116`).
- `waitReachable` polls TCP connect for up to `REACHABLE_DEADLINE_MS` = 60 000 (`:16`, `:118-127`) before the first request.
- Classifier calls retry after 1 000 ms, then 2 000 ms, and the third failure is thrown (`RETRY_WAITS_MS`, `retryClassifier`, `:171-183`). A classifier error is a 422 with `kind: classifier` (`errorReply`, `:92-94`).
- A chat-only classifier has no probability: `chatVerdict` (`:234-246`) asks for one `verdict` call with `yes` (pass), `no` (fail), or anything else (unsure).
- Before classification, JSON body keys are reordered to match the order in `expect` (`keysInExpectedOrder`, `:206-224`).
- The overall verdict (`summarise`, `:138-143`) is `fail` if any scenario failed, else `unsure` if any was unsure, else `pass`.

Held by code: the floor, the retries, the verdict rule, the order, the key reordering. Held by prose: the classifier's instructions (`:53-57`): judge only from the status, headers and body shown, and a partly correct answer is not a pass.

## Connected to

- **owns:** the scenario format, the outcome rule, and the verdict shape.
- **owned-by:** none. `agent/orchestrator.ts:643` calls `POST /verdicts` with `{ feature, address }`.
- **joins:** `agent/coder.ts` for `FEATURE_PATTERN`, `isRepository` and `runGit` (`agent/judge.ts:8`); `agent/telemetry.ts` for `recordLlm` and `tracked` (`agent/judge.ts:9`).
- **looks-like-but-is-not:** the review judge in `agent/reviewer.ts` (`review-judge.md`) reads review findings, not scenarios. It shares the word "judge" only.

## If you change this

- **Hits:** the response shape is read by the orchestrator's `Verdict` type (`agent/orchestrator.ts:643`). Required scenario fields (`parseScenario`, `:326-332`) apply to every scenarios repo. `CONFIDENCE_FLOOR` changes every probability outcome (`:300-304`).
- **Does not hit:** `agent/reviewer.ts` and `agent/prompts/review-judge.md`; neither imports this file. The sandbox itself: the judge only sends it HTTP requests.

## Surfaces

| Surface | Role |
|---|---|
| `agent/orchestrator.ts` | posts `/verdicts`, reads the verdict |
| scenarios repo | provides `scenarios/<feature>/*.json` |
| sandbox app | receives the scenario requests |
| classifier model | answers the `shows` question per scenario |
| coders | see only the verdict summary, not the scenario or the logged responses (`agent/judge.ts:97`) |

## See

- Source: `agent/judge.ts`
- Related: [reviewer](reviewer.md), [sandbox](../runtime/sandbox.md)
