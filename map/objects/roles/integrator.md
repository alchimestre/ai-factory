---
type: object
cluster: roles
universe: live
status: verified
verified: 2026-12-16
commit: 970dabb
entity: agent/integrator.ts
---

# integrator

The integrator role (`agent/integrator.ts`, port 8443) is a git-only HTTP service that merges feature branches onto integration, installs the shared skeleton and promotes the merged candidate; no model runs in it.

## Why this shape

Only the orchestrator may call it (`agent/integrator.ts:46-49`), and requests run one at a time through a queue (`agent/integrator.ts:39-44`), so two merges never race on the integration branch. Every check is a code check; the integrator has no prompt.

## Shape

- Routes: `POST /merges` (`agent/integrator.ts:54`), `POST /skeleton` and `POST /skeleton/candidates` (:64), `POST /promotions` (:73); any other request gets 404 (:79). A caller other than the orchestrator gets 403 (:46-49; `ORCHESTRATOR` pattern at :11).
- `/merges` needs `feature` matching `FEATURE_PATTERN`, `branch` matching `agents/<pod>/<feature>` (`BRANCH_PATTERN`, :15), and a full `sha` (:54-57).
- `mergeFeature` (`agent/integrator.ts:83`) returns one of four statuses: `already integrated` when the sha is an ancestor of integration (:87); `conflict` with the file list (:95); `skeleton` when the candidate changes recorded skeleton paths, answered 409 (:104, :60); `merged` with the candidate ref (:108).
- The skeleton record is `.git/skeleton-paths.json` (`agent/integrator.ts:112-120`).
- `installSkeleton` (`agent/integrator.ts:125`) returns the `written` and `unchanged` paths. `skeletonCandidate` (:135) pushes the same commit to `refs/candidates/skeleton-<sha>` and returns `{ candidate }`; integration and the skeleton record stay unchanged.
- `promote` (`agent/integrator.ts:173-180`) moves integration to the candidate.
- `freshBase` (`agent/integrator.ts:193-201`) resets and cleans the work clone (`reset --hard`, `clean -ffdx`) before use.

Held by code: caller check, route shape, the three patterns, the skeleton refusal, the merge statuses.
Prose: none. The integrator has no prompt file.

Citations: `agent/integrator.ts:9-15,39-60,83-120,123-201`

## Connected to

- **owns:** the integration branch and the skeleton record in the work clone (`${DATA_DIR}/integration`, `agent/integrator.ts:10`).
- **owned-by:** the orchestrator, which calls all three routes (`agent/orchestrator.ts:522`, `:563`, `:588`); `deploy/roles.ts:96` lists it as the only caller.
- **joins:** `agent/coder.ts` (`FEATURE_PATTERN`, `INTEGRATION`, `isRepository`, `runGit`, imported at `agent/integrator.ts:5`), `agent/skeleton.ts` (`skeletonProblem`, `SKELETON_COMMIT_SUBJECT`, :6), and `agent/reviewer.ts` (`freshBase`, `gitIn`, `agent/reviewer.ts:7`).
- **looks-like-but-is-not:** the coder's feature branches. The coder pushes `agents/<pod>/<feature>` (`agent/coder.ts:134`); the integrator only reads them.

## If you change this

- **Hits:** `agent/integrator.ts` is imported by `agent/reviewer.ts:7` and `agent/test/integrator.test.ts`. `freshBase` and `gitIn` change what the reviewer checks out. `SKELETON_COMMIT_SUBJECT` is imported by `agent/skeleton.ts:6`, `agent/integrator.ts:6`, `agent/push-gate.ts:3`. The route paths are called at `agent/orchestrator.ts:516`, `:546`, `:571`. The four status strings are read at `agent/orchestrator.ts:550`, `:554-556`.
- **Does not hit:** the coder's push path and its branch names (the coder never imports the integrator); the judge and the reviewer's prompts.

## Surfaces

| Surface | Role |
|---|---|
| orchestrator | writes: calls `/skeleton/candidates`, `/skeleton`, `/merges`, `/promotions`; reads the replies |
| coder | writes: its branches are merged; restores skeleton files on rework (`agent/orchestrator.ts:568`) |
| reviewer | reads: `freshBase` and `gitIn` set its checkout |
| push gate | reads: matches the skeleton commit subject (`agent/push-gate.ts:3`) |

## See

- Source: `agent/integrator.ts`
- Related: [orchestrator](orchestrator.md), [coder](coder.md), [reviewer](reviewer.md)
