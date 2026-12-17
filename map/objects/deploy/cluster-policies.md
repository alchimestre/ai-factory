---
type: object
cluster: deploy
universe: live
status: verified
verified: 2026-12-16
commit: 970dabb
entity: deploy/cluster.yaml
---

# cluster-policies

Three ValidatingAdmissionPolicies in `deploy/cluster.yaml`, each with a binding, that check the identity and the shape of agent pods, sandbox pods and agent certificates at admission.

## Why this shape

The launcher holds RBAC to create pods and Jobs in its sandbox namespace, and RBAC cannot say what those pods contain. The policies check the requesting username and the object's fields at admission, so a sandbox pod with a host namespace, or one created by any other identity, is refused even when its caller has create rights.

## Shape

- `agents-pods` (`deploy/cluster.yaml:5-51`): CREATE on pods and UPDATE on `pods/ephemeralcontainers`, bound to namespaces labelled `factory.example/agents: "true"`. The creator must be the StatefulSet controller or kube-controller-manager (`:24-25`). Every cert-manager CSI volume must name common name `${POD_NAME}` (`:26-27`), issuer `agents-ca` of kind `Issuer` (`:28-29`), no IP or URI SANs (`:30-31`), and DNS names `${POD_NAME}.<service>.<namespace>.svc` (`:32-35`). No volume or env reference may read the `agents-ca` secret (`:36-41`).
- `agents-certificaterequests` (`:55-79`): `certificaterequests` from the CSI driver service account for `agents-ca`, or from cert-manager for `agents-ca-bootstrap` (`:65-66`). The only `Certificate` allowed is `agents-ca` on `agents-ca-bootstrap` (`:67-68`). Bound to the same label (`:78`).
- `sandbox-pods` (`:83-118`): CREATE only from the job controller, kube-controller-manager, or the `launcher` service account of the namespace named by its `factory.example/agents-namespace` label (`:93-94`). Runtime class must match the sandbox namespace's `factory.example/runtime-class` label when that label exists (`:95-96`). `automountServiceAccountToken: false` (`:97-98`), `enableServiceLinks: false` (`:99-100`), no host network, PID or IPC (`:101-102`), only PVC or emptyDir volumes (`:103-104`), no privileged containers (`:105-106`), and a `phase` label of `fetch`, `build`, `run` or `inspect` (`:107-108`). Bound to `factory.example/sandboxes: "true"` (`:118`).

Citations: `deploy/cluster.yaml:24-41`, `deploy/cluster.yaml:65-68`, `deploy/cluster.yaml:93-108`, `launcher/test/admission-phases.test.ts:33`

Limits of these rules:
- `agents-pods` line 24 has no operation guard, so it also refuses an ephemeral-container update by anyone else (`:16`).
- The CSI rules check only the cert-manager volumes a pod has (`variables.certVolumes`, `:19-20`). A pod with none passes, and no rule requires one.
- No rule covers Issuer, Secret, Role or ServiceAccount objects.
- `launcher/test/admission-phases.test.ts:33` is the only test that reads `deploy/cluster.yaml`, and it checks only the phase rule.

## Connected to

- **owns:** the three policies and their bindings in `deploy/cluster.yaml:1-118`.
- **owned-by:** a cluster admin applies the file with `kubectl apply -f deploy/cluster.yaml` (`README.md:139`). The header says apply once per cluster before the first factory (`deploy/cluster.yaml:1`).
- **joins:** `deploy/factory.ts:25-28` defines the labels the policies read. `deploy/factory.ts:57-60` puts them on the agents and sandbox namespaces. `deploy/factory.ts:292-301` writes the cert volume the agents-pods rules check. `launcher/sandbox.ts:389-390` sets the automount and service-link fields the sandbox-pods rule requires, and `launcher/sandbox.ts:256` and `:404` set the PVC and emptyDir volumes.
- **looks-like-but-is-not:** the NetworkPolicies in `deploy/sandbox-policies.ts` and `deploy/factory.ts:126-128` and `:151-160` restrict traffic. They are not admission and need no cluster reapply. `launcher/docker.ts` runs sandboxes in local Docker and is not checked by these policies.

## If you change this

- **Hits:**
  - Label keys in `deploy/factory.ts:25-28`, through the matchLabels at `deploy/cluster.yaml:51`, `:78`, `:118` and the expressions at `:93` and `:95`.
  - Cert volume shape in `deploy/factory.ts:292-301` (issuer, common name, DNS names), through `deploy/cluster.yaml:26-35`.
  - Agent workload kind: `deploy/cluster.yaml:24` admits only the StatefulSet controller, so agents rendered as Deployments or bare pods are refused.
  - CA names `agents-ca` and `agents-ca-bootstrap` in `deploy/factory.ts:63-78`, through `deploy/cluster.yaml:28` and `:65-68`.
  - Sandbox pod fields in `launcher/sandbox.ts` (phase labels, automount, service links, volume kinds), through `deploy/cluster.yaml:97-108` and `launcher/test/admission-phases.test.ts:33`.
  - The launcher's service account name `launcher` (`deploy/factory.ts:142`), through `deploy/cluster.yaml:93`.
  - Any edit to the policy file: every cluster needs `kubectl apply -f deploy/cluster.yaml` (`README.md:163-166`).
- **Does not hit:**
  - NetworkPolicies in `deploy/sandbox-policies.ts:30-67`: namespaced network rules, not admission.
  - Viewer RBAC from `deploy/factory.ts:217-226` and `viewer/viewer.yaml`.
  - The git host proxy's client-certificate check in `deploy/forgejo-proxy.conf:8-12`, which runs in nginx, not admission.

## Surfaces

| Surface | Role |
|---|---|
| kube-apiserver | enforces: refuses requests that fail a rule |
| Cluster admin (`kubectl apply`) | writes the policies and their bindings |
| StatefulSet controller | the only identity allowed to create agent pods |
| Launcher service account | creates sandbox pods and Jobs, checked by `sandbox-pods` |
| cert-manager CSI driver and controller | creates CertificateRequests; the controller renews `agents-ca` |

## See

- Source: `deploy/cluster.yaml`
