---
type: object
cluster: deploy
universe: live
status: verified
verified: 2026-12-16
commit: 970dabb
entity: deploy/forgejo-setup.sh
---

# forgejo

Forgejo is the in-cluster Git host of each factory, `forgejo-0` in the agents namespace, serving the `factory/code` and `factory/scenarios` repos over TLS; `deploy/forgejo-setup.sh` creates its users, repos and push rules.

## Why this shape

Forgejo listens on localhost only and trusts the `X-WEBAUTH-USER` header that the in-pod nginx proxy sets from the client certificate's common name. Each agent's identity is therefore its pod name, and the setup script creates one Forgejo user per pod so push rules can name it (`deploy/factory.ts:85-95`, `deploy/forgejo-proxy.conf:3-18`).

## Shape

- StatefulSet `forgejo` (`deploy/factory.ts:116`): container `forgejo`, image `codeberg.org/forgejo/forgejo:17.0.3` (`:100`), and container `proxy`, image `nginx:1.31-alpine` (`:106`). The TLS volume carries `digital signature,server auth` (`:115`).
- Forgejo settings (`:86-95`): HTTP on `127.0.0.1:3000`, SSH off, SQLite, install lock on, registration disabled, reverse-proxy authentication on, auto-registration off.
- Proxy (`deploy/forgejo-proxy.conf`): port 443 with `ssl_verify_client on` (`:8-12`). The `$agent` user comes from the certificate's CN (`:3-6`). It proxies to `127.0.0.1:3000` and sets `X-WEBAUTH-USER` (`:15-18`). `deploy/forgejo-proxy.sh:1-7` reloads nginx when `/tls/tls.crt` changes, checked every 60 seconds.
- Setup (`deploy/forgejo-setup.sh`, run by `deploy/up.sh:12` after rollout):
  - Admin `factory` gets a random password, rotated every run (`:16-19`). Private repos `code` and `scenarios` (`:20-21`, `:51-54`).
  - One user per pod from `agent_pods` (`:41-44`, `ensure_user` `:46-49`).
  - Access (`grant_access`, `:56-62`): coder and integrator write `code`; judge reads `scenarios`; others read `code`.
  - Rules: existing ones are deleted (`reset_rules`, `:84-92`). Then `agents/<pod>/**` per coder and `integration` per integrator (`protect_code`, `:64-76`), and `main` for `factory` only (`protect_scenarios`, `:78-82`). `close_everything_else` sleeps 1.1 seconds (`:100`) and closes `**` and tags (`:99-103`).

Citations: `deploy/factory.ts:81-117`, `deploy/forgejo-proxy.conf:3-18`, `deploy/forgejo-proxy.sh:1-7`, `deploy/forgejo-setup.sh:8-103`, `deploy/up.sh:12`

## Connected to

- **owns:** the Forgejo StatefulSet and its proxy (`deploy/factory.ts:81-117`), and the users, repos and rules that `deploy/forgejo-setup.sh` writes.
- **owned-by:** the factory file renders the StatefulSet. `deploy/up.sh:12` runs the setup script.
- **joins:** the cluster policies, where agent certificates must have CN equal to the pod name (`deploy/cluster.yaml:26-27`) and issuer `agents-ca` (`:28`). The launcher fetches archives through `launcher/launcher.ts:197-198` with the launcher's client certificate (`deploy/factory.ts:173`). The viewer draws git tool calls to `forgejo-0` (`viewer/state.ts:29`, `:86`). The bench scripts write through `kubectl exec` (`bench/project.sh:12,24-27`, `bench/push-scenarios.sh:8-17`).
- **looks-like-but-is-not:** the `update` hook in `deploy/hooks.ts:6-24` guards the local bare repos in local mode. It is not the Forgejo rule set, though `README.md:112` describes both.

## If you change this

- **Hits:**
  - Names `forgejo` and `forgejo-0`: `deploy/factory.ts:82,88,181`, `deploy/forgejo-setup.sh:13`, `viewer/state.ts:29`, `bench/project.sh:12`, `bench/push-scenarios.sh:8`.
  - Role prefixes `coder`, `integrator`, `judge` in `deploy/forgejo-setup.sh:39,58,60,69-70`, which drive the grants and rules.
  - Repo names and owner (`factory`, `code`, `scenarios`), branches `main`, `integration` and `agents/` (`deploy/forgejo-setup.sh:8,20-21,69,74,80`), and `CODE_REPO` at `deploy/factory.ts:182`.
  - The reverse-proxy settings (`deploy/factory.ts:93-95`) and the header name in `deploy/forgejo-proxy.conf:18`. They must change together.
  - Port 3000 in `deploy/forgejo-setup.sh:36` and `deploy/factory.ts:87`.
  - The archive path at `launcher/launcher.ts:197`.
  - Any new StatefulSet in the namespace: `agent_pods` gives every StatefulSet except `forgejo`, `operator` and `npm-cache-0` a Forgejo user (`deploy/forgejo-setup.sh:43`).
- **Does not hit:**
  - `deploy/sandbox-policies.ts`, `launcher/sandbox.ts` and `launcher/browser-job.ts`. None mentions Forgejo, and sandbox pods do not reach it.
  - Local mode: `deploy/hooks.ts`, `deploy/local.ts`, and the bare repos behind them.
  - Sandbox admission rules at `deploy/cluster.yaml:83-118`.

## Surfaces

| Surface | Role |
|---|---|
| Agent pods (coder, integrator, judge, others) | git read and write over HTTPS on `forgejo-0.forgejo.<ns>.svc` (`deploy/factory.ts:205-206`) |
| Launcher | reads archives of the code repo (`launcher/launcher.ts:197-198`) |
| Viewer | draws git tool calls to `forgejo-0`; makes no Forgejo calls (`viewer/state.ts:86`) |
| Bench scripts | write through `kubectl exec forgejo-0` (`bench/project.sh:24-27`, `bench/push-scenarios.sh:10-17`) |
| Cluster admin via `deploy/up.sh` | runs `deploy/forgejo-setup.sh` after rollout |

## Limits

- No test covers `deploy/forgejo-setup.sh` or the proxy files. `deploy/test` and `launcher/test` do not reference them.
- No NetworkPolicy selects `forgejo`. The client certificate is the only gate, and the proxy trusts any certificate signed by `agents-ca`.
- The admin password is passed on argv: `deploy/forgejo-setup.sh:19` and `:35-36` (`curl -u`), and `bench/push-scenarios.sh:10`. Other processes in the pod or on the operator host can read it.

## See

- Source: `deploy/forgejo-setup.sh`
