---
type: object
cluster: runtime
universe: live
status: verified
entity: launcher/launcher.ts
verified: 2026-12-16
commit: 970dabb
---

# launcher

The launcher is the sandbox service the orchestrator calls: `launcher/launcher.ts` runs it in the cluster, and `launcher/docker.ts` is the same service bound to local Docker.

## Why this shape

The orchestrator asks for a sandbox per commit and never touches the cluster. The launcher owns the sandbox's life (fetch, build, run, destroy) as a reconcile loop over labelled cluster objects (`launcher/launcher.ts:139-173`), so its state is read back from the cluster each pass and does not live in the process.

## Shape

- Control API, orchestrator only: `handleControl` (`launcher/launcher.ts:71-88`) refuses any caller but `config.orchestrator` (`:73`). Routes: `POST /sandboxes` starts (`:78`), `GET /sandboxes/<id>` describes (`:79`), `DELETE /sandboxes/<id>` destroys and answers 202 (`:80`), `POST /sandboxes/<id>/inspections` inspects (`:77`). Other methods get 405 (`:81`).
- Start checks the observer role runs one replica: `requireSingleReplica` is called at `launcher/launcher.ts:94` and defined at `:103-105`.
- Reconcile pass lists claims, jobs and pods by `SANDBOX_LABEL` (`:151-153`), observes each claim, and advances it with `nextAction` (`:156-160`). A pass that overlaps the previous one is skipped (`:138-141`). One failing sandbox does not stop the others (`:158-159`).
- Advance: fetch job, then build job, then service, observer policy and run pod (`:163-173`).
- Destroy: `removeSandbox` (`:175-183`) deletes jobs, pods, services, policies and the claim with the sandbox label, then drops its archive tokens (`:182`).
- Archive: a fetch job receives a one-use URL from `issueArchiveUrl` (`:185-189`). `handleArchive` (`:191-207`) deletes the token on first use and streams the git host's archive for that commit.
- Launcher pod reads the cluster API through its service account: `kubeOptions` (`:215-224`); log reads are capped by `readCapped` (`:226-230`).
- Docker binding: `launcher/docker.ts:69-95` serves the same control routes; its inspect route is at `:80-83`. It loads `project-sandbox.json` overrides at `:15` and `:216`. The cluster launcher reads no overrides.
- Docker keeps the stderr of browser runs and the exit output of child processes as bounded tails via `createTail` (`launcher/docker.ts:143`, `:398`; `launcher/tail.ts`).

Known limits:
- Archive tokens live in memory (`launcher/launcher.ts:54-55`). A restart fails in-flight fetches.
- The single-replica check runs at start only (`launcher/launcher.ts:102`). An observer scaled up later is admitted until the sandbox's TTL ends.

## Connected to

- **owns:** the sandbox lifecycle in the cluster (claim, jobs, pods, service, policies) and the archive endpoint. `launcher/docker.ts` owns the same lifecycle on local Docker.
- **owned-by:** the orchestrator calls it (`agent/orchestrator.ts:623-648` for `/sandboxes` and `:435` for inspections). `agent/agent.ts:170` reads `LAUNCHER_URL`.
- **joins:** `launcher/sandbox.ts` (shapes and state rules), `launcher/inspection.ts` and `launcher/browser-job.ts` (inspection), `launcher/docker.ts`.
- **looks-like-but-is-not:** `viewer/server.ts` reads sandbox pods by label. It never calls the launcher.

## If you change this

- **Hits:** the control routes, status codes or body shapes break `agent/orchestrator.ts:429` and `:607-632`. `deploy/factory.ts:167` runs `launcher/launcher.ts`. `deploy/local.ts:190` runs `launcher/docker.ts`. Changes to `nextAction` or `observe` in `launcher/sandbox.ts` change every reconcile pass.
- **Does not hit:** `viewer/server.ts`. It reads pods and logs and never calls `/sandboxes`.

## Surfaces

| Surface | Role |
|---|---|
| orchestrator (`agent/orchestrator.ts`) | writes: POST, GET, DELETE `/sandboxes`; inspections |
| agent (`agent/agent.ts`) | reads `LAUNCHER_URL` |
| deploy (`deploy/factory.ts`, `deploy/local.ts`) | runs the launcher script |
| Git host | reads: the archive, through the launcher's archive endpoint |
| Kubernetes API | writes and reads claims, jobs, pods, services, policies |

## See

- Source: `launcher/launcher.ts`, `launcher/docker.ts`
- Related: [sandbox](sandbox.md), [browser-inspection](browser-inspection.md)
