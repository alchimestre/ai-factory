---
type: object
cluster: viewer
universe: live
status: verified
entity: viewer/server.ts
verified: 2026-12-16
commit: 970dabb
---

# viewer

The viewer is the factories page: `viewer/server.ts` serves `viewer/index.html` and streams each factory's pods, logs and sandboxes to it over SSE.

## Why this shape

One server serves both the cluster and a local repository: it reads pods and logs from the cluster API, or `state.json`, log files and `docker ps` for a local factory (`viewer/server.ts:249`). The page is one file that reads its diagram geometry from a shared module, so the page and its tests use the same numbers (`viewer/geometry.js:1`).

## Shape

- Process: `PORT` defaults to 8080 (`viewer/server.ts:15`). The page is read once at startup (`:41`). Local mode is set by `FACTORY_REPO` (`:43`).
- Cluster view: `poll` (`:248-256`) lists namespaces by `FACTORY_SELECTOR` (`:18`, `factory.example/agents=true`) and observes each factory's pods and `${name}-sandboxes` pods. Sandboxes are grouped by `sandboxesOf` (`:378-388`) from the `SANDBOX_LABEL` pod label.
- Local view: `observeLocal` (`:303-322`) reads `state.json` for pids and ports, and `readNewLines` (`:349-367`) reads each `logs/<pod>.log` from its last offset. Local sandboxes come from `docker ps` filtered by `factory.local=<name>` (`:334-346`).
- Logs: one stream per container, `follow` (`:391-405`). `onLogLine` (`:436-445`) dedupes lines on their leading timestamp. Each factory keeps `LOG_LINES_KEPT` 40 lines of `LOG_LINE_CHARS` 400 (`:27-28`).
- Events: `/events` is the SSE stream (`:103`). Pulses are sent as `event: pulse` (`:365`, `:444`). The page opens it with `EventSource('events')` (`viewer/index.html:145`). `/logs` serves a sandbox's log lines (`:111`, `index.html:225`).
- State folding: `applyLine` (`viewer/state.ts:33-49`) keeps open calls from `calling` and `called` lines, drops a pod's calls on `started` (`:44`), and records feature outcomes (`settleFeature`, `:56-62`).
- Commands: `commandArgs` (`viewer/commands.ts:33-41`) accepts `up`, `run`, `down`, `destroy` (`:5`), with `run` needing a known project (`:24-30`). `setupArgs` (`:43-46`) accepts only `factory.yaml` or `factories/<name>.yaml`. The POST routes `/commands` and `/setup` exist only when `LOCAL_REPO` is set (`viewer/server.ts:115`). The page posts them with `x-factory-viewer: 1` (`viewer/index.html:358`).
- Caller check: `isLocalCaller` (`viewer/commands.ts:18-21`) requires a loopback address, a loopback Host and the header. The gate is at `viewer/server.ts:123`.
- Layout: `index.html:96-97` sets `CODERS_PER_COLUMN` 8 and `SANDBOXES_PER_COLUMN` 4. Columns are placed at `index.html:433-452`. Label placement uses `callLabelSpot` (`viewer/geometry.js:25-37`).
- Cluster deployment: `viewer/viewer.yaml` puts the Deployment in namespace `factory-viewer` (`:4-5`, `:26-56`). The ClusterRole grants only `list` on namespaces (`:15-17`). Each factory grants the viewer's service account `get` and `list` on pods and pod logs in its namespaces (`deploy/factory.ts:217-226`). The service listens on 8091 (`viewer/viewer.yaml:65`).
- Code ConfigMap: `viewer/kustomization.yaml:5` packs `server.ts`, `state.ts`, `commands.ts`, `index.html` and `geometry.js` into `viewer-code`. `server.ts:290` imports `yaml` dynamically because the ConfigMap has no `node_modules`.

Known limits:
- `viewer/server.ts:167` says a command dies with the viewer once it writes again, because it is not detached.
- Two labels are copied, not imported: `viewer/server.ts:17-19` must match `AGENTS_LABEL` in `deploy/factory.ts:25` and `SANDBOX_LABEL` in `launcher/sandbox.ts:1`.

## Connected to

- **owns:** the cluster and local observation, the SSE stream, the local command endpoints and the page's layout.
- **owned-by:** none; the viewer reads the state the factory writes.
- **joins:** `deploy/factory.ts:217` (`viewerAccess`), `deploy/destroy.ts:4` (`LABEL_KEY` `factory.local`, which the local sandbox filter uses), `launcher/sandbox.ts` (`SANDBOX_LABEL`, copied). The log line shapes come from the agents, per the comment at `viewer/state.ts:1`.
- **looks-like-but-is-not:** `viewer/geometry.js` is shared with `index.html` and its tests, not a model of the factory.

## If you change this

- **Hits:** a change to `SANDBOX_LABEL` or `FACTORY_SELECTOR` stops the viewer seeing sandboxes or factories (`viewer/server.ts:17-19`). A change to log line fields breaks `applyLine` (`viewer/state.ts:33-49`) and the page. Changes to `commands.ts` change what the page may run through `/commands` and `/setup`.
- **Does not hit:** the launcher. The viewer reads pods and logs and calls no launcher route.

## Surfaces

| Surface | Role |
|---|---|
| Kubernetes API (`factory-viewer` service account) | reads: namespaces, pods, pod logs |
| local Docker and `state.json` | reads: containers, pids, logs |
| `index.html` (browser) | reads: `/events`, `/logs`; writes: `/commands`, `/setup` |
| `deploy/local.ts` (run by the viewer, `viewer/server.ts:37`) | runs: `up`, `run`, `down`, `destroy`, `setup` |

## See

- Source: `viewer/server.ts`, `viewer/state.ts`, `viewer/commands.ts`, `viewer/geometry.js`, `viewer/index.html`, `viewer/viewer.yaml`
- Related: [launcher](../runtime/launcher.md), [sandbox](../runtime/sandbox.md)
