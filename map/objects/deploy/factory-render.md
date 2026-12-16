---
type: object
cluster: deploy
universe: live
status: verified
verified: 2026-12-16
commit: 970dabb
entity: deploy/factory.ts
---

# factory-render

`deploy/factory.ts` renders one factory file into every Kubernetes manifest the factory runs on, and `deploy/up.sh` applies the output.

## Why this shape

Namespace names, labels, pod DNS names and ports are read by the cluster policies, the launcher, the Forgejo setup script and the viewer. Rendering all of them from one file keeps those readers and the objects they name in step, so a factory cannot drift from what its policies bind to.

## Shape

- Input: one factory file. The agents namespace is `config.name` and the sandbox namespace is `${name}-sandboxes` (`deploy/factory.ts:39-40`). Sandbox egress must come from the file or an extension, or rendering throws (`:33-35`). Extension sandbox settings merge in at `:36`.
- Output: YAML on stdout from `app.synthYaml()` (`:54`). `deploy/up.sh:9` pipes it to `kubectl apply -f -`.
- Render order (`:43-53`): namespaces, CA, Forgejo, sandbox policies, npm cache, launcher, prompts ConfigMap, agents, viewer access, extension tool ConfigMaps, extension manifests.
- Labels on namespaces: `factory.example/agents` on the agents namespace, and `factory.example/sandboxes`, `factory.example/agents-namespace` and optionally `factory.example/runtime-class` on the sandbox namespace (`:57-60`, constants at `:25-28`).
- Launcher environment (`launcherEnv`, `:177-190`): `FORGEJO_URL` (`:181`), `CODE_REPO` (`:182`), `SANDBOX_NAMESPACE` (`:183`), the sandbox settings from `sandboxEnvironment` (`:185`, `deploy/extensions.ts:47`), `NPM_REGISTRY` (`:186`), and `AGENTS_NAMESPACE` and `POD_IP` from the downward API (`:187-188`).
- Agents (`agent`, `:228-256`): one StatefulSet per role. Each pod mounts a cert-manager CSI volume (`tlsVolume`, `:292-301`) and sets `automountServiceAccountToken: false` and `enableServiceLinks: false` (`:254`). Agent URLs follow `agentUrl` (`:303-305`).
- Viewer (`viewerAccess`, `:217-226`): a Role and RoleBinding in each namespace give ServiceAccount `viewer` in `factory-viewer` get and list on pods and pods/log.

Citations: `deploy/factory.ts:25-60`, `:177-190`, `:202-226`, `:228-256`, `:292-305`

## Connected to

- **owns:** the manifest set for one factory, the label constants (`deploy/factory.ts:25-28`), and the sandbox namespace name (`:40`).
- **owned-by:** the factory file (`factories/example.yaml`). The field list is in `README.md:185`.
- **joins:** `deploy/sandbox-policies.ts` (rendered at `:46`). `deploy/cluster.yaml` (its policies bind to the labels at `:25-28`, but the render does not read the file). `launcher/launcher.ts:33-48` (reads the launcher env names). `agent/agent.ts:25-26` (the extension directory must match `EXTENSIONS_DIR` at `deploy/factory.ts:24`). `viewer/viewer.yaml` (its service account must match `:218`).
- **looks-like-but-is-not:** `deploy/local.ts:188` builds the local launcher environment through `deploy/launcher-env.ts:5`. It shares `sandboxEnvironment` but emits no manifests, so local Docker mode is not affected by this file's manifests.

## If you change this

- **Hits:**
  - Label constants `deploy/factory.ts:25-28`, through the selectors and expressions at `deploy/cluster.yaml:51`, `:78`, `:93`, `:95`, `:118`.
  - Launcher env names at `:181-188`. `launcher/launcher.ts` reads them, `required(...)` at `:38`, `:39` and `:48`.
  - Pod and service DNS names from `agentUrl` (`:303-305`), `tlsVolume` (`:299`) and the Forgejo host at `:181` and `:205-206`. Read by `deploy/forgejo-setup.sh:41-44`, `viewer/state.ts:29`, and `deploy/cluster.yaml:32-35`.
  - The sandbox namespace name (`:40`), read by `launcher/launcher.ts:36` and `deploy/sandbox-policies.ts`.
  - The `EXTENSIONS_DIR` constant (`:24`), which `agent/agent.ts:25` must match.
  - Agent pod hardening (`:254`). No cluster policy checks agent pods for it; `deploy/cluster.yaml:97-100` covers sandbox pods only.
  - Tests in `deploy/test/factory.test.ts:18-56`.
- **Does not hit:**
  - `deploy/cluster.yaml`. The render does not read it, so editing the policies needs no change here (`deploy/factory.ts` has no reference to the file).
  - `deploy/local.ts` and `deploy/launcher-env.ts`, which build the local Docker environment and emit no manifests.
  - `launcher/docker.ts`, the local sandbox runtime.

## Surfaces

| Surface | Role |
|---|---|
| Cluster admin via `deploy/up.sh` | runs the render and applies its output (`up.sh:9`) |
| Launcher pod | reads its env from `launcherEnv` (`:177-190`) |
| Agent pods | read their env and mount the TLS volume (`:228-256`) |
| Viewer ServiceAccount `viewer` | reads pods and logs through the Roles at `:217-226` |
| Extension authors | add manifests and tool ConfigMaps (`:53`, `:198-200`) |

## See

- Source: `deploy/factory.ts`
