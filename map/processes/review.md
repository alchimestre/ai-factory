---
type: process
status: verified
verified: 2026-12-16
commit: 970dabb
consumes: [../objects/roles/reviewer.md, ../objects/roles/advisor.md, ../objects/runtime/evidence.md]
produces: [../objects/roles/orchestrator.md]
---

# review

Reviewers read a delivered feature's diff against its brief, and in judge mode a review judge decides whether the findings send it back.

## Input → Movement → Output

The orchestrator posts the feature brief, the commit and, for ui and ux types, the browser evidence to the reviewer's `/reviews` endpoint. The reviewer runs one review per type, and in judge mode a review judge keeps only findings tied to a numbered source or marked critical, and returns the disputed ones. The output is a per-type verdict with findings, which the orchestrator turns into a rework round, a disputed-findings consult, or a delivered feature, or, in advisory mode, into a report line.

## Why this shape

Judge mode awaits the review, because a blocking finding the judge drops must not send a coder back. Advisory mode starts the review without waiting, so a reviewer that hangs or rejects cannot change a delivery; its findings are collected at final integration (`agent/orchestrator.ts:333-335`).

## Steps

1. `agent/orchestrator.ts:334-335` starts `review` for every delivered round. `agent/orchestrator.ts:336-337` awaits it only in judge mode.
2. `agent/orchestrator.ts:486-489` (`askReview`) builds the request from `parseReviews` and posts it to `/reviews`.
3. `agent/reviewer.ts:255-273` (`handle`) reads the diff with `diffOf` (`:337-343`) and calls `reviewWith` (`:276-288`).
4. `agent/reviewer.ts:301-334` (`reviewAll`) runs each type. Only ui and ux receive evidence (`:301-308`). The result is approved when every type approves (`:330`).
5. `agent/reviewer.ts:189-201` (`reviewOf`) demotes a blocking finding to optional unless it sits on an added line, quotes the brief and has a fix. In judge mode, `agent/reviewer.ts:205-231` (`judgeReviews`) keeps findings with a valid source number or critical level and marks critical findings the judge disputes.
6. `agent/orchestrator.ts:497-501` reads `approved`, or `judged.approved` in judge mode. Disputed findings go to `consult` at `:338-345`. A rejection with no dispute returns rework text at `:346-351`.
7. `agent/orchestrator.ts:69-75` (`runFinalIntegration`) collects advisory reviews with `collectReviews` (`agent/reviews.ts:14-25`), bounded by `REVIEW_WAIT_MS` (`agent/reviews.ts:7`), and reports them as "Reviews (advisory)".

## If you change this

- **Hits:** the review type names in `agent/brief.ts:15` (`REVIEW_NAMES`), the per-type prompts read at `agent/reviewer.ts:92`, the verdict rules in `agent/prompts/review-judge.md` and `agent/prompts/reviewer-rules.md`, `REVIEW_WAIT_MS`.
- **Does not hit:** the acceptance judge (`agent/judge.ts` does not import the reviewer), the scenario checks, the build and promotion path.

## Surfaces

| Surface | Role |
|---------|------|
| `agent/reviewer.ts` | Runs the types, the review judge, the diff and evidence |
| `agent/reviews.ts` | Collects advisory outcomes with a bounded wait |
| `agent/orchestrator.ts` | Posts reviews, reads the verdict, starts rework |
| `agent/prompts/review-judge.md` | The judge's steps and downgrade rule |

## See

- Objects: [reviewer](../objects/roles/reviewer.md), [advisor](../objects/roles/advisor.md), [evidence](../objects/runtime/evidence.md), [orchestrator](../objects/roles/orchestrator.md)
- Source: `agent/reviewer.ts`
