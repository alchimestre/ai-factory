---
description: Run a software factory on this machine (up, down, status) and send it a project (run)
argument-hint: "<up|down|status> <factory.yaml> | run <factory.yaml> <project>"
---

Drive the local factory from the repository root with `node deploy/local.ts $ARGUMENTS`.

| Arguments | Do |
|---|---|
| empty | Print the usage line above and the factory files in `factories/`; run nothing |
| `up <factory.yaml>` | Run it; on failure show the last 30 lines of each log it names under `.factory/<name>/logs/` beside the factory file |
| `down <factory.yaml>` | Run it |
| `status <factory.yaml>` | Run it |
| `run <factory.yaml> <project>` | Run it as a background job with no deadline: a project takes minutes to hours. Report the result JSON when it ends: `seconds`, `usage.cost`, `state`, then the `report` text |

`<project>` is a name under `projects/` or a directory holding `spec.md` and `scenarios/<set>/*.json`, such as `bench/specs/app`.

Every agent logs one JSON line per event to `.factory/<name>/logs/<pod>.log` beside the factory file. While a run is in progress, answer progress questions from the `delivered`, `delivery failed` and `judged` events in `orchestrator-0.log`.

Prerequisites: `npm ci`, a running Docker daemon, and `.env` holding the keys the factory file's `providerKeys` names.
