---
type: object
cluster: runtime
universe: live
status: verified
entity: launcher/browser-job.ts
verified: 2026-12-16
commit: 970dabb
---

# browser-inspection

`POST /sandboxes/<id>/inspections` runs a headless browser against a running sandbox's app and returns each path's result. The cluster binding is `launcher/browser-job.ts`, the local one is in `launcher/docker.ts`, and both share the request check, the script and the answer in `launcher/inspection.ts`.

## Why this shape

The browser runs in its own Job or container, with an egress policy that reaches only the app and the npm registry. The shared module keeps the request check, script and answer identical on both launchers (`launcher/inspection.ts:1`).

## Shape

- Constants (`launcher/inspection.ts`): browser image `DEFAULT_BROWSER_IMAGE` (`:5`), page budget `INSPECTION_DEADLINE_MS` 60000 (`:7`), install budget `INSTALL_DEADLINE_MS` 120000 (`:9`), `TOTAL_DEADLINE_MS` as their sum (`:11`), `MAX_PATHS` 5 (`:12`), `MAX_OUTPUT_BYTES` 10 MiB (`:13`), `AXE_CORE_VERSION` 4.10.2 (`:14`).
- Budget exit: `BUDGET_EXIT_CODE` 124 and `BUDGET_MESSAGE` (`:17-18`).
- Request check: the paths to inspect, or the reason the body is refused (`:46`).
- Status mapping, `inspectionStatus` (`:40-44`): a timeout answers 504, an oversize result 502, any other error has no status and propagates.
- Install inside the browser container: `npm install` of playwright and axe-core into `/tmp` (`launcher/inspection.ts:116`). The launcher also reads axe-core from its own package at load (`:85`).
- Cluster flow, `launcher/browser-job.ts`: no app pod IP gives `HTTP_NOT_SERVING`, 409 (`:38-39`, `launcher/sandbox.ts:116`). The local binding answers the same when the run is not ready (`launcher/docker.ts:114`). The Job is named `${id}-inspect-${suffix}` (`:40`) and carries `TOTAL_DEADLINE_MS` as its deadline (`:41`, Job shape at `launcher/sandbox.ts:266-279`). It creates the shared ingress policy `inspectionPolicy` (`:43`), the per-inspection egress policy `inspectionEgress` (`:44`) and the Job (`:45`), then parses the output (`:46`). The `finally` deletes the Job and the egress policy (`:51-53`).
- Local flow, `launcher/docker.ts`: the browser container is run at `:101-131` and its arguments built by `browserArgs` (`:134`). The local inspect route is at `:80-83`.
- Egress policy, `launcher/sandbox.ts:302-319`: run pod on `APP_PORT`, npm cache on the registry port, kube-dns on 53.

Known limits:
- `launcher/browser-job.ts:1` says the Job and its NetworkPolicy are "both deleted whatever happens". The `finally` deletes the Job and the egress policy only (`:51-53`). The ingress policy `${id}-inspect` (`launcher/sandbox.ts:286-297`) persists until `removeSandbox` deletes policies by label (`launcher/launcher.ts:177`).

## Connected to

- **owns:** the request check, the browser script, its budgets and the status mapping (`launcher/inspection.ts`).
- **owned-by:** `launcher/launcher.ts:77` (route to `inspect`), `launcher/docker.ts:80-83` (local route).
- **joins:** `launcher/sandbox.ts` (Job shape `:266-279`, ingress `:286-297`, egress `:302-319`).
- **looks-like-but-is-not:** the observer policy `observerPolicy` (`launcher/sandbox.ts:353-368`) admits the observer role, not the inspection pods.

## If you change this

- **Hits:** the budgets and `MAX_PATHS` shape every inspection answer. `inspectionStatus` changes the HTTP status `agent/orchestrator.ts:429` receives. Changes to `inspectionEgress` change what the browser can reach in both bindings.
- **Does not hit:** build and fetch Jobs (`launcher/sandbox.ts` `buildJob`, `fetchJob`). They have their own deadlines and do not read the inspection constants.

## Surfaces

| Surface | Role |
|---|---|
| orchestrator (`agent/orchestrator.ts:429`) | writes: paths; reads: per-path results and HTTP status |
| browser Job or container | reads: the app, through the egress policy; writes: the result on stdout |
| Kubernetes API (`launcher/browser-job.ts`) | writes: Job and egress policy; deletes both in `finally` |
| Docker (`launcher/docker.ts`) | runs: the browser container |

## See

- Source: `launcher/inspection.ts`, `launcher/browser-job.ts`, `launcher/docker.ts`
- Related: [launcher](launcher.md), [sandbox](sandbox.md)
