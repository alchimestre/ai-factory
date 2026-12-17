---
type: object
cluster: deploy
universe: live
status: verified
verified: 2026-12-16
commit: 970dabb
entity: deploy/git-host.ts
---

# git host

The bare git host (`deploy/git-host.ts`) is the in-cluster git host of each factory: pod `forgejo-0` in the agents namespace, serving the `factory/code` and `factory/scenarios` repos over TLS. `deploy/git-setup.sh` creates the repositories and installs their update hooks. The StatefulSet, pod and container keep the name `forgejo`, because addresses depend on it.

## Why this shape

The git host listens behind the in-pod nginx proxy, which sets the `X-WEBAUTH-USER` header from the client certificate's common name. Each agent's identity is therefore its pod name, and the update hooks (`deploy/hooks.ts`) name pods to decide who may push which branch.

## Shape

- StatefulSet `forgejo` (`deploy/factory.ts`, `gitHost`): container `forgejo` runs `node deploy/git-host.ts` from the agent image with data under `/data/git`, and container `proxy` runs `nginx:1.31-alpine`. The TLS volume carries `digital signature,server auth`.
- Proxy (`deploy/forgejo-proxy.conf`): port 443 with `ssl_verify_client on`. The `$agent` user comes from the certificate's CN. `deploy/forgejo-proxy.sh` reloads nginx when `/tls/tls.crt` changes.
- Setup (`deploy/git-setup.sh`, run by `deploy/up.sh` after rollout): bare `code` and `scenarios` repositories under `/data/git/factory`, an initial commit on `main`, and the update hooks. Running it again changes nothing.

## Connected to

- **owns:** the StatefulSet and its proxy, and the repositories that `deploy/git-setup.sh` writes.
- **owned-by:** the factory file renders the StatefulSet. `deploy/up.sh` runs the setup script.
- **joins:** the cluster policies, where agent certificates must have CN equal to the pod name and issuer `agents-ca`. The launcher fetches archives through its archive handler with its client certificate. The viewer draws git tool calls to `forgejo-0`. The bench scripts write through `kubectl exec`.
- **looks-like-but-is-not:** local mode uses the same update hooks on bare repos but no proxy.

## If you change this

- **Hits:** the names `forgejo` and `forgejo-0` (`deploy/factory.ts`, `viewer/state.ts`, `bench/*.sh`); repo names and owner (`factory`, `code`, `scenarios`) and `CODE_REPO`; the header name in `deploy/forgejo-proxy.conf`; the archive path in `launcher/launcher.ts`.
- **Does not hit:** `deploy/sandbox-policies.ts`, `launcher/sandbox.ts`, `launcher/browser-job.ts`, local mode.

## Surfaces

| Surface | Role |
|---|---|
| Agent pods | git read and write over HTTPS on `forgejo-0.forgejo.<ns>.svc` |
| Launcher | reads archives of the code repo |
| Viewer | draws git tool calls to `forgejo-0` |
| Bench scripts | write through `kubectl exec forgejo-0` |
| Cluster admin via `deploy/up.sh` | runs `deploy/git-setup.sh` after rollout |

## Limits

- No NetworkPolicy selects `forgejo`. The client certificate is the only gate, and the proxy trusts any certificate signed by `agents-ca`.

## See

- Source: `deploy/git-host.ts`, `deploy/git-setup.sh`
