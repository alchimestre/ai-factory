---
type: object
cluster: deploy
universe: live
status: verified
verified: 2026-12-16
commit: 970dabb
entity: deploy/npm-cache.yaml
---

# npm-cache

The npm cache is a single Verdaccio 7.2.0 StatefulSet (`deploy/npm-cache.yaml` is its config) in each agents namespace, which proxies `registry.npmjs.org` for the build and inspection pods of that factory, in both egress modes.

## Why this shape

Packages are fetched once and kept, and publishing is closed, so one build cannot plant a package for another (`deploy/factory.ts:119`, `deploy/sandbox-policies.ts:25`). The cache serves only the pods that install packages: build and inspection (`deploy/factory.ts:123`).

## Shape

- Config (`deploy/npm-cache.yaml`): storage at `/verdaccio/storage` (`:1`), htpasswd file in that storage with `max_users: -1` (`:3-5`), uplink `npmjs` at `https://registry.npmjs.org/` (`:6-8`), and for `**`: `access: $all`, `publish: nobody`, `unpublish: nobody`, `proxy: npmjs` (`:10-14`).
- Render (`npmCache()`, `deploy/factory.ts:120-139`): ConfigMap `npm-cache` holding the config (`:121`), headless service on `NPM_CACHE_PORT` (`:122`), one replica with a 10Gi data volume (`:17`, `:138`). Image `verdaccio/verdaccio:7.2.0` (`:19`, `:132`). The pod sets `automountServiceAccountToken: false` (`:137`).
- Ingress NetworkPolicy (`:123-129`): TCP 4873 from pods in the sandbox namespace whose `phase` label is `build` or `inspect`. Fetch and run pods are not admitted.
- No egress policy is rendered for the cache (`policyTypes: ['Ingress']`, `:128`), so it can reach the upstream registry.
- Clients: build pods reach the cache through `deploy/sandbox-policies.ts:40` (DNS for the host) and `:44` (TCP 4873) in `cilium` mode, and through `:63` in `open` mode. Inspection pods reach it through `launcher/sandbox.ts:314`. Inspection pods get `npm_config_registry` from the launcher (`launcher/sandbox.ts:271`); build pods get it only when `sandbox.env` names `${NPM_REGISTRY}` (the Node extension does), expanded by `expandEnv` (`launcher/sandbox.ts:399-416`). Its value is `NPM_REGISTRY` (`deploy/factory.ts:186`, read at `launcher/launcher.ts:48`). `launcher/browser-job.ts:44` passes it to the inspection egress.
- Host name: `npm-cache.<agents-namespace>.svc.cluster.local` from `npmCacheHost` (`deploy/sandbox-policies.ts:26-28`).

Citations: `deploy/npm-cache.yaml:1-15`, `deploy/factory.ts:119-139`, `deploy/sandbox-policies.ts:40-63`, `launcher/sandbox.ts:234,271,314`

## Connected to

- **owns:** the cache pod, its config and its ingress rule (`deploy/factory.ts:120-139`).
- **owned-by:** `deploy/factory.ts` renders it. The port constant `NPM_CACHE_PORT` lives in `deploy/sandbox-policies.ts:5`.
- **joins:** `deploy/sandbox-policies.ts` (sandbox egress to the cache). `launcher/sandbox.ts:110-113` (`NPM_CACHE_POD` label and the peer selector the policies use). `launcher/launcher.ts:48`, `launcher/sandbox.ts:399-416` (`expandEnv`) and `launcher/browser-job.ts:44` (registry URL). `extensions/node/extension.yaml` (`npm_config_registry: ${NPM_REGISTRY}`).
- **looks-like-but-is-not:** `${BUILD_CACHE}` is the stack-neutral build cache: the Docker volume `<factory>-build-cache` locally (`launcher/docker.ts`), the claim `build-cache` in `<name>-sandboxes` on Kubernetes (`deploy/factory.ts` `namespaces`, mounted by `buildJob` in `launcher/sandbox.ts`). Changing this file does not change it.

## If you change this

- **Hits:**
  - `NPM_CACHE_PORT` (`deploy/sandbox-policies.ts:5`), used in the ingress rule (`deploy/factory.ts:128`), the container port (`:133`) and the sandbox egress (`deploy/sandbox-policies.ts:44`, `:63`).
  - Phase labels `build` and `inspect` (`deploy/factory.ts:123`). The launcher sets them, and `deploy/cluster.yaml:107-108` admits only those phases.
  - Pod label `app: npm-cache` (`launcher/sandbox.ts:110`), which the ingress selector and `npmCachePeer` both use.
  - Host name in `deploy/sandbox-policies.ts:26-28`, read by `deploy/factory.ts:186` and `deploy/sandbox-policies.ts:40`.
  - Storage path `/verdaccio/storage` (`deploy/factory.ts:135` mount) against `deploy/npm-cache.yaml:1` and `:4`.
  - The publish rule (`deploy/npm-cache.yaml:12-13`), which the policy comment at `deploy/sandbox-policies.ts:25` relies on.
  - Test: `deploy/test/factory.test.ts:48`.
- **Does not hit:**
  - The build cache (`launcher/docker.ts` volume, `build-cache` claim), which is a separate, stack-neutral cache.
  - The git host (`deploy/factory.ts:81-117`). Only the sandbox egress rules and the cache's ingress rule name this pod.
  - The upstream host `registry.npmjs.org` in build egress comes from the Node extension's `allowedHosts` (`extensions/node/extension.yaml`), not core. That rule covers build pods, not the cache's own egress.

## Surfaces

| Surface | Role |
|---|---|
| Build pods (sandbox namespace) | read packages through the cache |
| Inspection pods (sandbox namespace) | read packages through the cache |
| Launcher | sets `npm_config_registry` in inspection Jobs, and in build pods only through `${NPM_REGISTRY}` in `sandbox.env` (the Node extension sets it); it does not reach the cache itself |
| `registry.npmjs.org` | read by the cache through uplink `npmjs` |
| Cluster admin via `deploy/up.sh` | applies the StatefulSet and its config |

## See

- Source: `deploy/npm-cache.yaml`
