---
type: process
status: verified
verified: 2026-12-16
commit: 970dabb
consumes: [../objects/roles/planner.md, ../objects/roles/orchestrator.md]
produces: [../objects/roles/judge.md, ../objects/roles/reviewer.md]
---

# code

A coder edits one feature on its own branch and pushes a commit that the push gate has checked.

## Input → Movement → Output

The orchestrator sends the feature brief, and any feedback from the previous round, to a coder pod as an A2A request. The coder edits and commits with its git tools, and its final `git_push` with a commit message runs the push gate before it pushes to `agents/<coder>/<feature>`. The output is a new commit on that branch, which the orchestrator reads as the round's tip, or a refused push that leaves the branch where it was.

## Why this shape

The orchestrator can tell whether a round delivered only by comparing the branch tip with the last one (`agent/orchestrator.ts:307-312`). A push that skipped the gate could land a leaked secret or a skeleton edit on the branch, and the judge would then check code that no reviewer saw.

## Steps

1. `agent/orchestrator.ts:303-306` loops over the rounds. `agent/orchestrator.ts:305-306` builds the request with `coderRequest` (`:697-704`) and sends it with `ask`.
2. `agent/prompts/coder.md:8` sets the sandbox contract. `agent/prompts/coder.md:21` says the push with a `message` ends the run.
3. `agent/coder.ts:120`, `:152` expose `git_checkout` and `git_commit`. `agent/coder.ts:281-284` (`notOnFeatureBranch`) refuses commits off the feature branch. `agent/coder.ts:286-292` (`commitAll`) stages and commits.
4. `agent/coder.ts:166` exposes `git_push`. `agent/coder.ts:295-318` (`pushBranch`) runs `checkDependencies` and `pushRefusal` at `:300-304`, commits the pending changes at `:311`, pushes with `push origin HEAD` at `:312`, and ends the run at `:317`.
5. `agent/push-gate.ts:91-104` (`leaks`) scans the staged changes and `base..HEAD`. `agent/push-gate.ts:115-133` (`pushRefusal`) runs `add --all` at `:116`, `diffProblems` at `:119`, and `gateProblems` at `:127-130`, and returns the refusal text at `:132`.
6. `agent/orchestrator.ts:309-312` treats a round with no new tip as "Not delivered" and returns. Otherwise the tip goes to the judge (`agent/orchestrator.ts:314`).

## If you change this

- **Hits:** the push gate's checks in `agent/push-gate.ts:91-133`, the git tool contracts in `agent/coder.ts:120-202`, the branch name `agents/<coder>/<feature>` in `agent/orchestrator.ts:296`, the coder prompt `agent/prompts/coder.md`.
- **Does not hit:** the integrator's merges (no push gate on them), the reviewer and judge verdicts, the launcher's build and inspection Jobs.

## Surfaces

| Surface | Role |
|---------|------|
| `agent/coder.ts` | Git and file tools, `pushBranch` |
| `agent/push-gate.ts` | Leak, dependency and skeleton checks before the push |
| `agent/orchestrator.ts` | Sends rounds, reads the branch tip |
| `agent/prompts/coder.md` | The coder's contract for the sandbox and the push |

## See

- Objects: [coder](../objects/roles/coder.md), [orchestrator](../objects/roles/orchestrator.md), [push-gate](../objects/runtime/push-gate.md)
- Source: `agent/coder.ts`
