---
type: object
cluster: roles
universe: live
status: verified
verified: 2026-12-16
commit: 970dabb
entity: agent/operator.ts
---

# operator

The operator (`agent/operator.ts`) is a CLI that sends one specification file to the orchestrator as an A2A task, answers the judge's open questions from stdin, and prints the report.

## Why this shape

The operator calls no model. It is the one place a person answers the judge's unsure verdicts, so it polls the orchestrator's open questions and reads one answer per line from stdin (`agent/operator-questions.ts:1`). Its pod name is `operator-0` because the orchestrator accepts that caller (`deploy/roles.ts:67`, `agent/operator.ts:2`).

## Shape

- Usage: `node agent/operator.ts <spec-file>` (`agent/operator.ts:1`, :14). Missing path throws (:14).
- Requires `ORCHESTRATOR_URL` (:11) and `POD_NAME` (:15).
- Sends the specification to the orchestrator and waits for its task (:10-17).
- Stdin lines `pass` or `fail <note>` answer open questions through `answerQuestions` (`agent/operator.ts:21-29`); the poll is `GET /questions` (`agent/operator-questions.ts:61`).
- Prints the report text of the finished task (:37).

Held by code: the usage check, the two required environment variables, the answer grammar parsed by `answerQuestions`.
Prose: none. The operator has no prompt.

Citations: `agent/operator.ts:1-37`, `agent/operator-questions.ts:1,61`

## Connected to

- **owns:** the operator CLI and its answer loop (`agent/operator-questions.ts`).
- **owned-by:** the person running it, or the deployed operator pod (`deploy/factory.ts:213`).
- **joins:** the orchestrator (`CALLERS` in `deploy/roles.ts:67`; `/questions` served by `agent/agent.ts:104`).
- **looks-like-but-is-not:** `bench/orchestrator.ts`. It is the operator for bench and local runs and prints one JSON line; it does not import this file.

## If you change this

- **Hits:** `agent/operator.ts` has no importer in the repository. `agent/operator-questions.ts` is imported by `agent/operator.ts` and tested by `agent/test/operator-questions.test.ts`. The `/questions` route is served at `agent/agent.ts:104` and polled at `agent/operator-questions.ts:61`. `ORCHESTRATOR_URL` is set at `deploy/factory.ts:213` and `deploy/local.ts:147`.
- **Does not hit:** `bench/orchestrator.ts` (its own usage line and stdin spec); the planner (`deploy/roles.ts:82` lists `operator` as a caller of the planner, but this file never calls it; `PLANNER_URL` at `deploy/factory.ts:213` is unused here).

## Surfaces

| Surface | Role |
|---|---|
| orchestrator | writes: receives the specification as an A2A task; reads: `GET /questions` |
| person | writes: stdin `pass` or `fail <note>`; reads: the printed report |
| deploy | writes: sets `ORCHESTRATOR_URL` and `PLANNER_URL` on the pod (`deploy/factory.ts:213`) |

## See

- Source: `agent/operator.ts`
- Related: [orchestrator](orchestrator.md), [judge](judge.md)
