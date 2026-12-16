---
type: object
cluster: runtime
universe: live
status: verified
entity: launcher/sandbox.ts
verified: 2026-12-16
commit: 970dabb
---

# sandbox

`launcher/sandbox.ts` defines a sandbox's shared shapes and state rules: the Kubernetes objects a sandbox is made of, and the functions that read its state. The cluster and Docker launchers both import it.

## Why this shape

A sandbox's state is read from labels and annotations on cluster objects (`observe`, `launcher/sandbox.ts:151-165`), so a restarted launcher recomputes it from the cluster. The step rules are one pure function, `nextAction` (`:132-139`), so reconcile and tests share it.

## Shape

- Labels and ports: `SANDBOX_LABEL` is `factory.example/sandbox` (`launcher/sandbox.ts:1`). `APP_PORT` 8080 (`:2`) is the app. `ARCHIVE_PORT` 8080 (`:4`) is the archive server; it is a separate constant. `AGENT_PORT` 8443 (`:5`), `DNS_PORT` 53 (`:6`).
- Limits: `DEFAULT_TTL_SECONDS` 7200 (`:8`). `DEFAULT_RESOURCES` requests 250m and 256Mi, limits 2 CPU and 2Gi (`:10`). `SANDBOX_UID` 1000 (`:25`).
- `nextAction` (`:132-139`): destroy if deleting or past `expiresAt`; then fetch, build, run, each waiting for the previous one to succeed. A failed step returns `null`, so it is not retried; the TTL eventually destroys it.
- `sandboxStatus` (`:141-149`): destroying, then failed, ready, built, starting, building, fetching, in that order.
- `observe` (`:151-165`): reads the claim's annotations, and the states of jobs `${id}-fetch`, `${id}-build` and pod `${id}-run`.
- `kubePaths` (`:95-103`): namespaced API paths for claims, jobs, pods, services and policies.
- `sandboxPodSpec` (`:386-396`): no service account token (`:389`), runs as `SANDBOX_UID` (`:391`), `restartPolicy: Never` (`:392`).
- `observerPolicy` (`:353-368`), named `${id}-observer`: ingress to the run pod on `APP_PORT` from the observer role's pods in the observer namespace (`:354-357`, `:365`).
- `inspectionPolicy` (`:286-297`), named `${id}-inspect`: ingress to the run pod on `APP_PORT` from pods labelled as inspections (`:292-294`).
- `inspectionEgress` (`:302-319`): an inspection pod may reach the run pod on `APP_PORT`, the npm cache on the registry port, and kube-dns on port 53 (`:313-315`).
- `labels` (`:408`): `{ [SANDBOX_LABEL]: id }`, plus `phase` when given.


## Connected to

- **owns:** sandbox shapes (claim, job, pod, service, policies) and the state rules over them.
- **owned-by:** `launcher/launcher.ts` (reconcile and API), `launcher/docker.ts` (local binding), `launcher/browser-job.ts` (cluster inspection).
- **joins:** `deploy/factory.ts:9` imports `AGENT_PORT`, `APP_PORT`, `ARCHIVE_PORT`, `NPM_CACHE_POD` and `roleOf`. `deploy/sandbox-policies.ts:1` imports `ARCHIVE_PORT`, `DNS_PORT`, `KUBE_DNS_PEER`, `NPM_CACHE_POD` and `npmCachePeer`. `viewer/server.ts:19` copies `SANDBOX_LABEL` as a literal; it does not import it.
- **looks-like-but-is-not:** `APP_PORT` and `ARCHIVE_PORT` are both 8080, but the app and the archive server are different services.

## If you change this

- **Hits:** the label value must change in `viewer/server.ts:19` as well, or the viewer stops seeing sandboxes (`viewer/server.ts:381`). Port constants feed `deploy/factory.ts:9` and `deploy/sandbox-policies.ts:1`. `nextAction`, `sandboxStatus` and `observe` drive every reconcile pass in `launcher/launcher.ts:156-160`. Policy shapes are applied by `launcher/launcher.ts` and `launcher/browser-job.ts`.
- **Does not hit:** `agent/orchestrator.ts`. It calls the launcher over HTTP and does not import this file.

## Surfaces

| Surface | Role |
|---|---|
| `launcher/launcher.ts` | reads state, writes objects |
| `launcher/docker.ts` | reads shapes and state rules |
| `launcher/browser-job.ts` | writes inspection job and policies |
| `deploy/factory.ts`, `deploy/sandbox-policies.ts` | read constants |
| `viewer/server.ts` | reads the label by literal copy |

## See

- Source: `launcher/sandbox.ts`
- Related: [launcher](launcher.md), [browser-inspection](browser-inspection.md)
