---
type: object
cluster: runtime
universe: live
status: verified
entity: agent/push-gate.ts
verified: 2026-12-16
commit: 970dabb
---

# push-gate

`agent/push-gate.ts` is the push gate: `pushRefusal` stages the branch, checks the diff, the project's test script and the leaks, and returns the reasons to refuse the push, or nothing. It has no mutation check; the sandbox's `factory/build` runs the mutants (`agent/prompts/coder.md:8`).

## Why this shape

The gate runs in code on every `git_push` before anything is pushed (`agent/coder.ts:301-303`), and its reasons reach the coder as text (`agent/push-gate.ts:132`). Each rule is a regex or a file comparison, so no model decides whether a push passes.

## Shape

- Test files, assertions, suppressions, stubs and skips are matched by regex (`agent/push-gate.ts:9-13`). The gate script names are `factory/build` and `factory/run` (`:15`).
- `diffProblems` (`:52-71`) refuses added suppression comments (`:56`), stubs, empty catches or TODOs (`:57`), skipped or narrowed tests (`:58`), new test files with no assertion (`:62`), deleted test files (`:64`), and a removed assertion that is not replaced (`:65-69`).
- `gateProblems` (`:74-76`) refuses a removed `factory/build` or `factory/run`. Stack rules come from the extensions' `push` gates (`pushCheck`, `agent/gates.ts`); Node refuses a changed or gutted `scripts.test` in `package.json` (`extensions/node/tools/gates.ts`).
- Each `push` gate also returns the names of the dependencies the branch adds (`added`). `pushRefusal` refuses a name the brief, the first user message of the coder's conversation, does not mention (`unnamedDependencies`); without a brief it checks nothing.
- `leaks` (`:91-104`) runs gitleaks with `agent/gitleaks.toml` on the staged changes and on commits since the merge base. Values are redacted (`--redact`, `:92`). A gitleaks error throws (`:99`), so a scan that did not run cannot read as clean.
- `agent/gitleaks.toml` extends the default rules (`:1-2`). It adds `hardcoded-credential` (`:4-7`): a quoted value of 12 or more characters assigned to a credential-like name. Test paths and placeholder words are allowlisted (`:10-12`).
- `skeletonEdits` (`:107-112`) refuses staged changes to paths the skeleton commit installed.
- `pushRefusal` (`:115-133`) runs `git add --all` (`:116`), diffs against the merge base with `origin/<source>` (`:117-118`), and returns the reasons under "Nothing was committed or pushed" (`:132`).
- `commitMessageProblem` (`:17-19`) requires `<type>: <what and why>` with type feat, fix, refactor, test, docs or chore (`:6-7`).

Held by code: all of the above. The messages are prose the coder reads, such as "fix the cause instead" (`:56`).

## Connected to

- **owns:** the push refusal rules, the commit message form, and the leak rule file.
- **owned-by:** `agent/coder.ts` calls `pushRefusal` and `commitMessageProblem` from `pushBranch` (`:287`, `:295-303`).
- **joins:** `agent/skeleton.ts:6` supplies `SKELETON_COMMIT_SUBJECT`; `agent/gitleaks.toml` is read through `GITLEAKS_CONFIG` (`agent/push-gate.ts:88`).
- **looks-like-but-is-not:** the mutation check. `factory/build` in the sandbox runs it (`agent/prompts/coder.md:8`). `GATE_SCRIPTS` (`:15`) only checks that the scripts exist on the branch; it does not run them.

## If you change this

- **Hits:** `agent/coder.ts:18` is the only importer, so changes reach the coder's `git_commit` and `git_push` only. `GATE_SCRIPTS` changes which scripts a branch may not drop. `agent/gitleaks.toml` changes leak results for every push.
- **Does not hit:** `agent/integrator.ts` does not import this file; the integration merge is not gated here. The sandbox's mutation threshold: it is set in the sandbox, not here.

## Surfaces

| Surface | Role |
|---|---|
| `agent/coder.ts` | calls `pushRefusal` and `commitMessageProblem`; returns the refusal to the coder |
| coder | reads the refusal text and fixes the branch |
| gitleaks | external binary; reports leaks as JSON |
| git | supplies the staged diff, merge base and file trees |

## See

- Source: `agent/push-gate.ts`
- Related: [coder](../roles/coder.md), [sandbox](sandbox.md)
