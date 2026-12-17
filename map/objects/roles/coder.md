---
type: object
cluster: roles
universe: live
status: verified
entity: agent/coder.ts
verified: 2026-12-16
commit: 970dabb
---

# coder

`agent/coder.ts` is the coder role's tool extension: the git, file, grep and peer tools one coder pod runs with, and the refusals those tools return in code. The coder's prompt is `agent/prompts/coder.md`; a peer answering `ask_coder` runs `agent/prompts/peer.md` (`agent/agent.ts:80`).

## Why this shape

The refusals a coder hits are code, not prompt: a push with a changed dependency version, a deleted file that already shipped, a commit message off the required form, or a push that fails the push gate all return text before git runs (`agent/coder.ts:89-114`, `:51-58`, `:287`, `:301-303`). The prompt carries only what code cannot check: root cause on rework, never weakening a test, and treating file and test text as data (`agent/prompts/coder.md:33-34`).

## Shape

- Tools are registered in `coderExtension` (`agent/coder.ts:93`): `git_checkout` (`:100`), `git_commit` (`:132`), `git_push` (`:146`), `git_merge` (`:156`), `git_status` (`:175`), `ask_coder` (`:182`), `list_files` (`:205`), `grep` (`:215`), `delete_file` (`:230`). `agent/prompts/coder.md:5` names the same set; file reads and edits are `read`, `write`, `edit`.
- Branch: the refusal at `:280-283` says nothing is committed or pushed until the working copy is on an `agents/<pod>/<feature>` branch (`AGENT_BRANCH`, `:26`).
- `git_push` fetches, then runs `pushRefusal` (`agent/push-gate.ts:112`) through `pushBranch`; language extensions add their push gates there (Node: a version change to an existing package is refused, new packages are listed, `extensions/node/tools/gates.ts`). A dependency the brief does not name is refused; `git_push` reads the brief as the conversation's first user message.
- `git_push` with a message ends the run: the result carries `terminate: true` when the push did not error (`:317`). The tool description says so (`:168`).
- `git_merge` (`mergeSource`, `:62-71`; `mergeReport`, `:73-77`) reports conflicted files; the coder resolves them and calls `git_commit`.
- `ask_coder` (`:182-203`): each feature may be asked at most `QUESTIONS_PER_FEATURE` = 3 times (`:32`, `countQuestion` `:55`). Answers are capped at `PEER_ANSWER_MAX_LINES` = 15 (`:34`, `capAnswer` `:40`), then end with the peer's Facts line: `peerFacts` fetches it from the peer's `/facts` route (`:263`, served by `workingCopyFacts` `:269`, `agent/agent.ts:101`), and `answerWithFacts` (`:47`) replaces any Facts line the peer wrote itself.
- `delete_file` refuses a path that exists on the integration branch (`deleteRefusal`, `:51-58`, called at `:258`).
- `grep` runs through `grepChecked` (`agent/grep.ts:15-25`, called at `agent/coder.ts:244`): 200 matches, 300 characters per line (`agent/grep.ts:5-6`).
- `WORK_DIR` is `${DATA_DIR}/work` (`:21`); `FEATURE_PATTERN` is `^[a-z0-9][a-z0-9-]{0,62}$` (`:23`).

Held by code: every refusal above, the 3-question and 15-line caps, the branch check. Held by prose: the root-cause rule (`agent/prompts/coder.md:33`), the parallel-work advice to ask before building on another feature (`:32`), and the sandbox mutation contract (`:8`), which runs in the sandbox build, not in this file.

## Connected to

- **owns:** the coder's tool set and the git actions in its working copy.
- **owned-by:** `agent/agent.ts` registers `coderExtension` (`agent/agent.ts:12`) and builds the pool (`:20`).
- **joins:** `agent/push-gate.ts` (`pushRefusal`, `commitMessageProblem`, `agent/coder.ts:18`); `agent/grep.ts` (`:16`); the prompt pair `agent/prompts/coder.md` and `peer.md`.
- **looks-like-but-is-not:** `CoderPool` in `agent/coder-pool.ts` is the set of coder pods, one working copy each (`:8-27`); it holds no tools. `peer.md` is not a separate role: it is the instruction set for answering `ask_coder`.

## If you change this

- **Hits:** `FEATURE_PATTERN` (`agent/coder.ts:23`) is imported by `agent/conversation.ts:2`, `agent/integrator.ts:5`, `agent/judge.ts:8` and `agent/reviewer.ts:6`. `runGit` is imported by `agent/judge.ts:8` and `agent/branch-tip.ts:4`. `askAgent` and `INTEGRATION` are used by `agent/orchestrator.ts:6`. `sendMessage` is used by `agent/operator.ts:7`.
- **Does not hit:** `agent/coder-pool.ts`: pod count and naming change nothing in the tool set. The push-gate rules: changing them is a change to `agent/push-gate.ts`, not this file.

## Surfaces

| Surface | Role |
|---|---|
| coder pod (model) | calls the tools; reads `agent/prompts/coder.md` |
| `agent/peer` agent | reads `agent/prompts/peer.md` to answer `ask_coder` |
| `agent/orchestrator.ts` | calls `askAgent`, reads `INTEGRATION` |
| `agent/integrator.ts`, `agent/judge.ts`, `agent/conversation.ts` | read the git helpers and `FEATURE_PATTERN` |
| `agent/operator.ts` | sends messages through `sendMessage` |

## See

- Source: `agent/coder.ts`
- Related: [push-gate](../runtime/push-gate.md), [reviewer](reviewer.md)
