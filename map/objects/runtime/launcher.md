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

- Control API, orchestrator only: `handleControl` (`launcher/launcher.ts:72-90`) refuses any caller but `config.orchestrator`. Routes: `POST /sandboxes` starts, `GET /sandboxes/<id>` describes, `DELETE /sandboxes/<id>` destroys and answers 202, `POST /sandboxes/<id>/inspections` inspects, `POST /sandboxes/<id>/apps` with `{ name }` starts a second app on the sandbox's build (`:79`). Other methods get 405.
- Second apps: `startApp` (`launcher/launcher.ts:206-236`) answers 409 unless the sandbox's run pod is ready, then creates a service, observer policy and run pod named `<id>-app-<name>` on the build's claim, pinned to the run pod's node (the claim is ReadWriteOnce). Asking again answers the app's state. Its objects carry `OWNER_LABEL`, and `removeSandbox` deletes them before the sandbox's own.
- Start checks the observer role runs one replica: `requireSingleReplica` is called at `launcher/launcher.ts:94` and defined at `:103-105`.
- Reconcile pass lists claims, jobs and pods by `SANDBOX_LABEL` (`:151-153`), observes each claim, and advances it with `nextAction` (`:156-160`). A pass that overlaps the previous one is skipped (`:138-141`). One failing sandbox does not stop the others (`:158-159`).
- Advance: fetch job, then build job, then service, observer policy and run pod (`:163-173`).
- Destroy: `removeSandbox` (`:291-300`) deletes the second apps' objects, then jobs, pods, services, policies and the claim with the sandbox label, then drops its archive tokens.
- Archive: a fetch job receives a one-use URL from `issueArchiveUrl` (`:185-189`). `handleArchive` (`:191-207`) deletes the token on first use and streams the git host's archive for that commit.
- Launcher pod reads the cluster API through its service account: `kubeOptions` (`:215-224`); log reads are capped by `readCapped` (`:226-230`).
- Docker binding: `launcher/docker.ts:73-104` serves the same control routes; its inspect route is at `:85-88`. A second app (`startAppOn`) is a container on the sandbox's volume, kept in the sandbox map under its own id; a sandbox's teardown removes its apps before the volume. It loads `project-sandbox.json` overrides at `:15` and `:216`. The cluster launcher reads no overrides.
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
- **Does not hit:** `viewer/server.ts`. It reads pods and logs and never calls `/sandboxes`. A second app's run pod or container carries its own `<id>-app-<name>` sandbox id, so the viewer draws it as a sandbox with only a run phase.

## Surfaces

| Surface | Role |
|---|---|
| orchestrator (`agent/orchestrator.ts`) | writes: POST, GET, DELETE `/sandboxes`; inspections; apps |
| agent (`agent/agent.ts`) | reads `LAUNCHER_URL` |
| deploy (`deploy/factory.ts`, `deploy/local.ts`) | runs the launcher script |
| Git host | reads: the archive, through the launcher's archive endpoint |
| Kubernetes API | writes and reads claims, jobs, pods, services, policies |

## See

- Source: `launcher/launcher.ts`, `launcher/docker.ts`
- Related: [sandbox](sandbox.md), [browser-inspection](browser-inspection.md)
