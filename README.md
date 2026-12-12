# ai-factory

A software factory, on Kubernetes or as local processes: give it a written specification, and LLM agents plan the features, code each one on its own branch, build and test it in an isolated sandbox, and merge it onto an always-green `integration` branch. An independent judge checks every feature against hidden acceptance scenarios that the coders never see.

![Agents and services](architecture.svg)

## Agents

Models are set per factory; the column shows `factories/example.yaml`.

| Agent | Does | Model | Source |
|---|---|---|---|
| Orchestrator | Calls `deliver_plan`, which delivers each feature as soon as its brief, published by the planner through `POST /plan/brief` (planner callers only) or found in the planner's reply, is complete and its dependencies are integrated, then integrates them | Claude Sonnet, low effort | `agent/orchestrator.ts` |
| Planner | Splits the specification into ordered features and writes one brief per feature; when several features extend an application whose shared files (`server.js`, `package.json`) do not exist yet, it writes those files once, with a loader over a per-feature module directory, in a `## Shared skeleton` section, and the orchestrator inserts them into each brief marked `Shared skeleton: yes` so the features run in one wave without merge conflicts; given a `Plan id:` line it first publishes one shared `Outline` (every feature with its dependencies, then the shared contracts) and, when needed, the `Shared skeleton` to the orchestrator with `publish_brief` (posting to `ORCHESTRATOR_URL`), and its reply holds only the assumptions and too-large features; the orchestrator then asks the planner for every feature's brief concurrently, each in its own A2A conversation (`Feature: <name>` plus the outline), retries a failed request once, and starts each feature as its brief arrives | Claude Opus, low effort | `agent/prompts/planner.md` |
| Coder | Implements one feature on `agents/<pod>/<feature>`, test first; cannot run anything. Coders run in parallel: one asks another over A2A (`ask_coder`, read-only answer) and merges its branch when its feature depends on it | Claude Sonnet, medium (3 replicas) | `agent/coder.ts` |
| Advisor | One fresh-context call that doubts a failed delivery; the orchestrator consults it, no other agent does. Optional: omit `roles.advisor` | Claude Sonnet, medium | `agent/advisor.ts` |
| Reviewer | Reads a feature's diff against its brief after the judge passes it; advisory: its findings are reported, never sent back to the coder | Claude Sonnet, medium | `agent/reviewer.ts` |
| Judge | Runs a feature's acceptance scenarios against its sandbox | Jev | `agent/judge.ts` |
| Integrator | Merges delivered branches and promotes green candidates onto `integration` | none | `agent/integrator.ts` |
| Launcher | Builds and starts a SHA in the factory's sandbox namespace | none | `launcher/launcher.ts` |
| Local launcher | Does the launcher's work locally: builds and starts a SHA in a Docker container on 127.0.0.1 | none | `launcher/docker.ts` |

## How a feature lands

1. A coder pushes the feature branch.
2. The launcher builds it (`npm install && npm test`, or `factory/build`) and starts it (`node server.js` on port 8080, or `factory/run`).
3. The judge replays the feature's scenarios.
4. The reviewer reads the delivered commit's diff against the brief alongside integration, never before delivery; its findings are advisory, and the run report waits for them (up to 10 minutes) and shows "the review did not run" for a review that fails or times out.
5. Build and check failures go back to the coder, up to 3 rounds in total.
6. The integrator merges the branch onto `integration` as a candidate ref under `refs/candidates/`.
7. The candidate is built and tested; only a green candidate is fast-forwarded onto `integration`.
8. A conflict or a broken build goes back to a coder, who merges `integration` and resolves it.
9. The judge rechecks every integrated feature on the final build.

## Security model

| Boundary | Enforcement |
|---|---|
| Agent identity | mTLS certificates from cert-manager's CSI driver, one per pod, checked by admission policy (`deploy/cluster.yaml`) |
| Branch ownership | Forgejo push rules: a coder pushes only `agents/<its pod>/**`; only the integrator pushes `integration` |
| Hidden scenarios | Only the judge can read the `scenarios` repository |
| Untrusted builds | Sandboxes run in their own namespace, in a VM runtime when configured; builds reach only HTTPS, or only the npm registry with Cilium (`deploy/sandbox-policies.ts`) |

## Requirements

| Need | Version or note |
|---|---|
| Kubernetes | 1.30 or later with `ValidatingAdmissionPolicy`; tested on k3s and OrbStack |
| cert-manager | with `cert-manager-csi-driver`, both in namespace `cert-manager` |
| NetworkPolicy | enforced by the CNI, or sandboxes are not isolated from the network |
| Docker | builds the agent image |
| Keys | one per model provider in the factory config |
| Optional | a VM runtime class such as Kata for sandboxes; Cilium to limit builds to the npm registry |

## Configure a factory

Each factory is one YAML file in `factories/`; copy `factories/example.yaml`. Every file in `factories/` other than `example.yaml`, `sovereign.yaml` and `nemeton.yaml`, and a `factory.yaml` at the repository root, is git-ignored.

| Key | Meaning |
|---|---|
| `name` | Namespace of the agents; sandboxes run in `<name>-sandboxes` |
| `image` | Agent image |
| `roles.<role>.model` | `provider/model[:thinking]` for `orchestrator`, `planner`, `advisor` (optional), `coder`, `reviewer`, `judge`; a judge on a chat model answers Yes or No instead of reading label probabilities |
| `roles.<role>.replicas` | Coder pods; each works on one feature at a time |
| `roles.<role>.contextTokens` | Context size at which the agent compacts, for models that degrade before their window fills |
| `providerKeys` | Secret key name holding each provider's credential |
| `providers.<id>.baseUrl` | OpenAI-compatible endpoint of a provider outside pi-ai's catalog, such as a llama.cpp server; a role uses it as `<id>/<model id>`, and `providerKeys.<id>` names its key; every request carries the factory's namespace in `X-Caller-Namespace` |
| `providers.<id>.models` | Its models: `id`, `contextWindow`, `maxTokens`, optional `reasoning` |
| `sandbox.runtimeClass` | Runtime class for sandbox pods; omit for the cluster default |
| `sandbox.egress` | `cilium`: builds reach only the npm registry; `open`: builds reach any HTTPS host |
| `sandbox.allowedHosts` | Extra HTTPS hosts build pods may reach under `cilium`, e.g. a language's package registry; `open` already allows any HTTPS host |
| `sandbox.buildImage`, `runImage` | Build image; the app runs in `runImage`, or in the build image when omitted |
| `sandbox.buildCommand`, `runCommand` | Default build and start commands; a repository overrides them with `factory/build` and `factory/run` |
| `sandbox.env` | Environment variables for build and run pods; `PORT` and `npm_config_registry` stay the factory's |
| `sandbox.resources` | Kubernetes `resources` for sandbox pods; default 250m/256Mi requested, 2 CPUs/2Gi limit; locally only `limits.cpu` and `limits.memory` apply |
| `sandbox.buildDeadlineSeconds` | Seconds a sandbox build, the repository's tests included, may run; default 1800 |
| `extensions` | Extension directories, relative to the factory file (its symlink target when `factories/<name>.yaml` links into a project repo), applied in order; see [Extensions](#extensions) |

## Deploy

1. Install cert-manager and its CSI driver, once per cluster:

   ```sh
   helm repo add jetstack https://charts.jetstack.io
   helm install cert-manager jetstack/cert-manager -n cert-manager --create-namespace --version v1.21.3 --set crds.enabled=true --wait
   helm install cert-manager-csi-driver jetstack/cert-manager-csi-driver -n cert-manager --version v0.16.1 --wait
   ```

2. Apply the admission policies shared by all factories, once per cluster:

   ```sh
   kubectl apply -f deploy/cluster.yaml
   ```

3. Build the agent image where the cluster can use it. OrbStack and Docker Desktop see local images; for a remote node, import it there:

   ```sh
   docker build -f agent/Dockerfile -t ai-factory/agent:dev .
   ```

4. Fill in the keys; `.env` is git-ignored and becomes the factory's `factory-keys` Secret:

   ```sh
   cp .env.example .env
   ```

5. Deploy the factory, which also creates its Forgejo users, repositories and push rules:

   ```sh
   npm ci
   deploy/up.sh factories/example.yaml
   ```

To run several factories, deploy one file per factory; each gets its own namespaces, Forgejo and certificate authority. Rerun `deploy/up.sh` after editing a factory file.

## Run locally

The same roles run as one process each on `localhost`, with bare git repositories in place of Forgejo and Docker containers as sandboxes. `deploy/roles.ts` holds what both bindings share: roles, who may call each, and their settings.

| Command | Does |
|---|---|
| `/factory setup <factory.yaml>` | Writes a factory file from `factories/example.yaml`, named after the repository holding it, and git-ignores `.factory/` there |
| `/factory up <factory.yaml>` | Creates `.factory/<name>/` next to the factory file (repositories, prompts, agent data, logs) and starts every agent |
| `/factory status <factory.yaml>` | Each agent's process, URL and log |
| `/factory run <factory.yaml> <project>` | Starts `code.git` afresh from `<project>/base` or `<project>/seed` (empty without either), pushes its scenarios, sends its spec and prints the result JSON; `patch` names the integrated work as a diff under `.factory/<name>/runs/` |
| `/factory down <factory.yaml>` | Stops the agents and removes their sandboxes; data and the npm cache volume stay, and `up` resumes durable work |
| `/factory destroy <factory.yaml>` | Runs `down`, then removes every container and Docker volume labelled for this factory (the npm cache included) and deletes `.factory/<name>`; exits 1 if any step failed |

`/factory` is a slash command in `.claude/commands/factory.md`; without an agent, run `node deploy/local.ts` with the same arguments.

1. Install the dependencies and fill in the keys:

   ```sh
   npm ci
   cp .env.example .env
   ```

2. Start Docker, then the factory:

   ```sh
   node deploy/local.ts up factories/example.yaml
   ```

3. Send it a project, or a spec such as `bench/specs/app`:

   ```sh
   node deploy/local.ts run factories/example.yaml bench/specs/app
   ```

| Boundary | Local enforcement |
|---|---|
| Agent identity | Plain HTTP on loopback; a caller names itself in `x-factory-caller` and proves it with the factory's token, kept in `.factory/<name>/state.json` |
| Branch ownership | An `update` hook in `code.git`: a coder updates only `agents/<its name>/**`, the integrator only `integration` and `refs/candidates/**`; no agent updates `main` or `scenarios.git` |
| Hidden scenarios | Coders' file tools stop at their working copy, and `scenarios.git` is outside it |
| Untrusted builds | Docker containers with a work volume and no host mount, 2 CPUs and 2 GB unless `sandbox.resources.limits` says otherwise, all capabilities dropped (`--cap-drop ALL`), `--security-opt no-new-privileges` and a process limit (`--pids-limit 512`); unlike Kubernetes, local sandboxes have open egress; the app is published on `127.0.0.1` only; every Docker call has a deadline (60 s unless it has its own) and is killed when it passes |

Locally, `image`, `sandbox.runtimeClass`, `sandbox.egress`, `sandbox.allowedHosts`, `sandbox.resources.requests` and extension `manifests/` are ignored.

## Extensions

An extension adds a project's stack to a factory without changing this repository. It is a directory, usually in the project's own repository:

| Path | Effect |
|---|---|
| `extension.yaml` | `name` (lowercase letters, digits, dashes) and an optional `sandbox` block with any `sandbox.*` key; the factory file's own `sandbox` keys win, `env` and `allowedHosts` add up |
| `prompts/<role>.md` | Appended to that role's prompt, e.g. `coder.md`, `planner.md`, `reviewer.md` |
| `manifests/*.yaml` | Applied with the factory; `${AGENTS_NAMESPACE}` and `${SANDBOX_NAMESPACE}` are replaced |
| `tools/*.ts` | Agent tools: a default export `(context) => Extension` from `@earendil-works/pi-durable`, plus an optional `export const roles = ['coder']`; `context` holds `role` and `podName`. A tool imports only packages the agent image has |

```yaml
extensions: [../../my-project/factory/extension]
```

Images an extension names, such as a build image, are built and loaded into the cluster by the project, like the agent image.

## Run a specification

`bench/orchestrator.sh` pushes a spec's scenarios to the factory's Forgejo, sends the spec to its orchestrator and appends one JSON line of results:

```sh
FACTORY=factory bench/orchestrator.sh app results.jsonl 1
```

| Spec | Features |
|---|---|
| `bench/specs/app` | greet, counter, todos in one `server.js`; exercises merge conflicts |
| `bench/specs/hard` | calc, csv, inventory as separate apps |
| `bench/specs/toolbox` | slugify, celsius, wordcount as separate apps |

Before a new run, delete `integration` in the `code` repository: coders start from it when it exists.

To compare models, deploy one factory per model set and run the same spec on each.

## Build a project

`bench/project.sh` replaces the code repository's `main` with `<project>/seed`, deletes `integration`, pushes the project's scenarios, sends its spec to the orchestrator and prints the result. `<project>` is a name under the git-ignored `projects/` or a directory path, absolute or relative to the current directory:

```sh
FACTORY=factory bench/project.sh my-project
```

| Project entry | Holds |
|---|---|
| `seed/` | The starting code, committed as the new `main` |
| `prepare.sh` | Optional; runs with the seed copy's directory as its argument before the commit |
| `base` | Local only; `<repository> <commit>`: `main` becomes that commit with its history, in place of `seed/`; a relative path resolves from the project |
| `instance_id` | Local only; a SWE-bench instance id: the run also writes `prediction.jsonl` beside the patch |
| `spec.md` | The specification sent to the orchestrator |
| `scenarios/<set>/*.json` | Hidden acceptance scenarios, one set per feature |

## Factories view

One page for the whole cluster: every factory as a diagram of its pods, with the calls between them drawn while they run.

1. Deploy it, once per cluster:
   ```sh
   kubectl apply -k viewer/
   ```
2. Deploy or redeploy each factory with `deploy/up.sh`, which grants the view that factory's pods and agent logs.
3. Find the address of its LoadBalancer Service and open port 8091:
   ```sh
   kubectl -n factory-viewer get service viewer
   ```

The local factories of `deploy/local.ts` declared in a repository (`factory.yaml`, `factories/*.yaml`) get the same view on one machine, their processes as pods and their Docker containers as sandboxes:

```sh
FACTORY_REPO=. PORT=8091 node viewer/server.ts
```

In Orca, `viewer/` is a plugin that adds Factory Viewer to the tab bar's + menu; it shows the factories declared in the workspace's repository and runs `node` from Orca's `PATH`:

1. Load it once:
   ```sh
   orca plugin dev load viewer --json
   ```
2. Re-run the command it prints with `--approve <fingerprint>`: the worker starts `viewer/server.ts` and reads the workspace list.
3. Open a tab with + → Factory Viewer.

| Drawn | Source |
|---|---|
| Boxes, ready or not | Pods of every namespace labelled `factory.example/agents`, and of its sandbox namespace |
| Moving wires | Calls in flight: the `calling` and `called` log lines of the agents (`agent/telemetry.ts`) |
| Flashes | Model calls, tool calls and served requests in the agent logs |

## Benchmarks

| Script | Measures |
|---|---|
| `FACTORY=<name> bench/run.sh <results> <reps> <model>...` | Coder models on the cases in `bench/cases` |
| `bench/orchestrator.sh` | Orchestrator models on a whole spec |
| `FACTORY=<name> bench/planner.sh <results> <reps> <spec>...` | The deployed planner model on specs: time, cost, feature names and brief parts |
| `bench/tool-calls.ts` | Tool-call accuracy on `bench/tool-cases.ts` |
| `bench/score.ts`, `bench/score-orchestrator.ts` | Pass rate, rounds, time and cost from a results file |

## Develop

```sh
npm ci
npm run check
npm test
```

## Limits

- Experimental: tested on a single-node k3s cluster and on OrbStack.
- One orchestrator: specifications run one at a time.
- Coders cannot run code; every check happens in a sandbox.
- Apps must follow the runtime contract: port 8080, `server.js` at the root, `npm test`.
- A sandbox is keyed by SHA, so two builds of the same commit share one.
- The factories view has no login: whoever reaches its port sees pod, feature and model names.
- Locally, builds reach any host and npm's public registry, and the app can reach the host's ports; agents still refuse callers without the token.
- Locally, every agent is `localhost`, so call telemetry names the callee `localhost` and the factories view does not apply.
- One local factory per name: `up` refuses while its agents run.
- `bench/*.sh` drive a Kubernetes factory only; locally, `/factory run` sends one project.
