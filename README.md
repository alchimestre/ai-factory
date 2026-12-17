<p align="center">
  <img src="assets/readme/hero.svg" width="100%" alt="ai-factory: a written spec goes to a planner, three coders build feature branches, each is built and tested in a sandbox, checked by a judge against hidden scenarios, and merged onto an always-green integration branch">
</p>

Give ai-factory a written specification and LLM agents plan the features, code each one on its own branch, build and test it in an isolated sandbox, and merge it onto an always-green `integration` branch. An independent judge checks every feature against hidden acceptance scenarios that the coders never see.

| Runs on | Builds | Status | License |
|---|---|---|---|
| Kubernetes, or local processes with Docker sandboxes | Any stack through a language [extension](#extensions); Node, Python, Go, Rust and Zig ship | Experimental: tested on single-node k3s and OrbStack | [MIT](LICENSE) |

## Quick start (local)

Needs Node.js 24+, Docker, and one key per model provider named in the factory file.

1. Install the dependencies and fill in the keys:

   ```sh
   npm ci
   cp .env.example .env
   ```

   `npm test` also needs `gitleaks` on the `PATH` (`brew install gitleaks`); the agent image installs it.

   CI also runs `osv-scanner scan source --lockfile package-lock.json` (`brew install osv-scanner`) as its own `audit` job, weekly and on pushes that change the lockfile; a known vulnerability in a dependency fails that job, not the tests.

2. Start Docker, then the factory:

   ```sh
   node deploy/local.ts up factories/example.yaml
   ```

3. Send it a spec:

   ```sh
   node deploy/local.ts run factories/example.yaml bench/specs/app
   ```

The run prints its result JSON; the integrated work is saved as a diff under `.factory/<name>/runs/`. Every local command: [Run locally](#run-locally).

## How it works

![Agents and services](architecture.svg)

Models are set per factory; the column shows `factories/example.yaml`.

| Agent | Does | Model | Source |
|---|---|---|---|
| Orchestrator | Runs the plan with `deliver_plan`: starts each feature once its brief is complete and its dependencies are integrated, then integrates it. After a feature needed rework, its own model distills at most one durable lesson per role from what went wrong, without waiting on it; the orchestrator prepends what it has learned so far to the next coder's first round and to every planner request. Lessons persist in the orchestrator's own data, each capped at 300 characters, oldest dropped once a role's list passes 20 lessons or 1500 characters combined | Claude Sonnet, low | `agent/orchestrator.ts`, `agent/skills.ts` |
| Planner | Splits the spec into ordered features and writes one brief per feature; see [Planning](#planning) | Claude Opus, low | `agent/prompts/planner.md` |
| Coder | Implements one feature on `agents/<pod>/<feature>`, test first; cannot run anything. Asks another coder over A2A (`ask_coder`, read-only answer) and merges its branch when its feature depends on it | Claude Sonnet, medium (3 replicas) | `agent/coder.ts` |
| Advisor | One fresh-context call that doubts a failed delivery; only the orchestrator consults it. Optional: omit `roles.advisor` | DeepSeek v4.1 Flash, low | `agent/advisor.ts` |
| Designer | One fresh-context call that writes a markdown design system (tokens, layout, component states, feedback, WCAG 2.2 AA) for a specification; only the planner may call it (`POST /designs`). Optional: omit `roles.designer` | Claude Sonnet, medium | `agent/designer.ts` |
| Reviewer | Reads a feature's diff against its brief after the judge passes it, per review type (`code`, `ux`, `ui`, `safety`; each with its own prompt), with the types grouped into calls (code and safety together, ui and ux together), all on the reviewer's model; findings are advisory by default and never sent back to the coder, and with `review.merge: judge` they are sent back to the coder | Claude Sonnet, medium | `agent/reviewer.ts` |
| Judge | Runs a feature's acceptance scenarios against its sandbox, and lists and judges end-to-end journeys; see [Journeys](#journeys) | Jev | `agent/judge.ts` |
| Integrator | Merges delivered branches and promotes green candidates onto `integration` | none | `agent/integrator.ts` |
| Launcher | Builds and starts a SHA in the factory's sandbox namespace | none | `launcher/launcher.ts` |
| Local launcher | Builds and starts a SHA in a Docker container on 127.0.0.1 | none | `launcher/docker.ts` |

### Journeys

A journey is an end-to-end scenario set written by the specification's author. In the scenarios repository it lives at `e2e/<journey>/`: a `features.txt` whose first line is `Features: a, b`, and `*.json` steps in the scenario format, run in file-name order and sharing cookies as a feature's scenarios do. A project keeps them in `scenarios/e2e/<journey>/`; `deploy/local.ts run` and `bench/orchestrator.sh` push only `features.txt` and `*.json`, with the feature names suffixed as feature scenario sets are, and `e2e` is not counted as a feature. A journey name matches `[a-z0-9][a-z0-9-]{0,62}`.

| Route | Body | Answer |
|---|---|---|
| `POST /journeys` | `{"features": string[]}` | `200 {"journeys": [{"name", "features"}], "refused": [{"name", "unknown": string[], "reason"?}]}`. A journey naming a feature outside the list is refused with those names in `unknown`; one whose `features.txt` is missing or lacks a first line `Features: ...` is refused with `unknown: []` and a `reason`. Refused journeys are never run. A body whose `features` is not a string array answers `400` |
| `POST /verdicts` | `{"journey", "address"}` in place of `{"feature", "address"}` | The same verdict as for a feature; an unknown journey answers `422` |

| Judge route | Body | Answer |
| --- | --- | --- |
| `POST /verdicts` | `{feature, address}` | the verdict of the feature's scenarios |
| `POST /scenarios` | `{features: string[]}` | 200 `{missing: string[]}`: the features with no scenario file, in input order; 400 `{error}` for a malformed body |

Before any feature starts, the orchestrator calls `POST /scenarios` once with every feature of the plan (`scenario check failed` is reported when that fails, and every feature then starts). When at least one feature has scenarios, the features without are not started: `Not started: the judge has no acceptance scenarios for <feature>.` When none has, nothing is refused.

The judge's verdicts are `pass`, `fail` and `unsure`. On `unsure`, the orchestrator opens a question and waits for a person to answer it over HTTP, on the same server. Auth differs per route: `/plan/brief` accepts only planner callers, and `/questions` accepts only operator callers.

A question is `{"id": string, "kind": "judge"|"review", "feature": string, "commit": string, "scenarios": string[], "asked": string}`: `id` is 16 random lowercase hex characters and `asked` is ISO 8601. A `judge` question carries `scenarios`.

A `review` question is opened when the review judge (`review.merge` `judge`) ends its reply `UNSURE`: at least one CRITICAL review finding could be neither confirmed nor dismissed from the brief and diff. It carries `findings: string[]`, the lines under the reply's `## Disputed` heading, instead of `scenarios`. `pass` delivers the commit; `fail` sends the feature back to its coder with the note and the disputed findings as feedback, counting one round. With no answer in time, or the cap reached, the feature stops with `Stopped at <commit> for a person: the reviews dispute: <findings joined by "; ">.`

- `GET /questions` returns 200 `{"questions": Question[]}`: open questions only, oldest first.
- `POST /questions/<id>` takes `{"verdict": "pass"|"fail", "note"?: string}` with a note of at most 2000 characters, and returns 200 `{"ok": true}`.
- Errors: 400 `{"error": string}` for a bad body; 404 `{"error": string}` for an unknown or already-answered id; 403 for a caller that is not the operator (on both `/questions` routes).

| Orchestrator quota route | Body | Answer |
| --- | --- | --- |
| `POST /quota/spend` | `{provider: string, usd: number, tokens: number}` | 204; 400 for a null, non-object or malformed body, a non-string provider, or a non-finite or negative `usd`/`tokens` |
| `GET /quota/wait?provider=<id>` | none | 200 `{resumeAt?: number}`: epoch ms when the provider may call again (the moment enough spend leaves the window to fall below every reached limit; the latest when several are reached), absent when it may go; 400 without a provider |

The ledger is kept in the orchestrator's data directory (`quota.json`), so a restart keeps it. `quota paused` `{provider, limit, resumeAt}` and `quota resumed` `{provider}` are reported once per transition.

`pass` delivers the commit as if the judge had passed it. `fail` sends the feature back to its coder with the note as feedback, counting one round toward the round limit.

The orchestrator waits `humanTimeoutSeconds` (`HUMAN_TIMEOUT_SECONDS`, default 0; see [Configure a factory](#configure-a-factory)), and at most 50 questions are open at once. When a question times out, the cap is reached or the wait is 0, the feature stops as before: `Stopped at <commit> for a person: the judge could not decide on: ...`.

The operator CLI (`agent/operator.ts`) polls `GET /questions` every 2 s while it waits for its task, and reads `pass` or `fail <note>` from stdin. When stdin is not a TTY it answers nothing. Bench runs (`bench/orchestrator.ts`) answer nothing, and `deploy/local.ts run` sets `HUMAN_TIMEOUT_SECONDS=0`, so bench and local runs never wait.

### How a feature lands

```mermaid
flowchart LR
  push[Coder pushes<br/>feature branch] --> build[Launcher builds<br/>and starts it]
  build --> judge[Judge replays<br/>its scenarios]
  build -->|build fails| push
  judge -->|check fails| push
  judge -->|pass| merge[Integrator merges a<br/>candidate ref]
  judge -.->|pass| review[Reviewer reads<br/>the diff]
  review -->|judge:<br/>does not approve| push
  merge --> test[Candidate built<br/>and tested]
  test -->|conflict or red:<br/>coder merges integration| push
  test -->|green| integ[Fast-forward<br/>integration]
  integ --> final[Judge rechecks every<br/>feature on the final build]
```

| Step | Detail |
|---|---|
| Build | The language extension's `buildCommand` (Node: `npm install && npm test`), or the repository's `factory/build` |
| Start | The language extension's `runCommand` (Node: `node server.js`) on port 8080, or the repository's `factory/run` |
| Retries | Build and check failures go back to the coder, up to 3 rounds in total |
| Candidates | Merged under `refs/candidates/`; only a green candidate is fast-forwarded onto `integration` |
| Review | Reads the delivered commit's diff, never before delivery. `review.merge` sets its effect: `advisory` (default) reports findings and never blocks; `judge` waits for the review, a review-judge model (`agent/prompts/review-judge.md`, one extra call) drops duplicates and findings it cannot tie to a line or input in the diff, and its closing `APPROVE` or `REQUEST CHANGES` decides, sending back its findings. A send-back counts one of the 3 rounds. A review that fails to run never blocks. In advisory mode the run report waits up to 10 minutes and shows "the review did not run" when the review fails or times out |

### Planning

1. Given a `Plan id:` line, the planner publishes one shared `Outline` (every feature with its dependencies, then the shared contracts) to the orchestrator with `publish_brief`, which posts to `POST /plan/brief` on `ORCHESTRATOR_URL` (planner callers only). `finish_plan` publishes the assumptions and the features too large to build as sections over the same channel, so both reach the run report.
2. When several features extend an application whose shared files (entry file and build manifest, such as Node's `server.js` and `package.json`) do not exist yet, the planner also publishes the shared files with `publish_skeleton`: a loader over a per-feature module directory. The orchestrator first has the integrator commit those absent on integration as a candidate (`POST /skeleton/candidates`) and builds and starts it in a sandbox; a failure, or a build still running after 240 s, refuses `publish_skeleton` with the build log, and the planner fixes the files. Before the first feature starts, the orchestrator has the integrator commit them on integration (`POST /skeleton`, one `chore: shared skeleton` commit) and the integrator then refuses (409) any candidate that changes them. Each brief marked `Shared skeleton: yes` names the files instead of carrying them, so those features run in one wave without merge conflicts.
3. The orchestrator asks the planner for every feature's brief concurrently, each in its own A2A conversation (`Feature: <name>`, the outline and a `Brief id:` line). A standalone `write_brief` call ends the planner's turn with no model text, so the planner publishes the rendered brief to `POST /plan/brief` under that id and the orchestrator races that publish against the A2A reply. A failed request is retried once.
4. Each feature starts as soon as its brief arrives (published, or found in the planner's reply) and its dependencies are integrated.

## Security model

| Boundary | Kubernetes | Local |
|---|---|---|
| Agent identity | mTLS certificates from cert-manager's CSI driver, one per pod, checked by admission policy (`deploy/cluster.yaml`) | Plain HTTP on loopback; a caller names itself in `x-factory-caller` and proves it with the factory's token, kept in `.factory/<name>/state.json` |
| Branch ownership | Forgejo push rules: a coder pushes only `agents/<its pod>/**`; only the integrator pushes `integration` | An `update` hook in `code.git`: a coder updates only `agents/<its name>/**`, the integrator only `integration` and `refs/candidates/**`; no agent updates `main` or `scenarios.git` |
| Hidden scenarios | Only the judge can read the `scenarios` repository | Coders' file tools stop at their working copy, and `scenarios.git` is outside it |
| Untrusted builds | Sandboxes run in their own namespace, in a VM runtime when configured; builds reach only HTTPS, or only the factory's npm cache and `sandbox.allowedHosts` with Cilium (`deploy/sandbox-policies.ts`) | Docker containers with a work volume and no host mount, 2 CPUs and 2 GB unless `sandbox.resources.limits` says otherwise, `--cap-drop ALL`, `--security-opt no-new-privileges`, `--pids-limit 512`; open egress; the app is published on `127.0.0.1` only; every Docker call has a deadline (60 s unless it has its own) and is killed when it passes |

## Deploy on Kubernetes

| Need | Version or note |
|---|---|
| Kubernetes | 1.30 or later with `ValidatingAdmissionPolicy`; tested on k3s and OrbStack |
| cert-manager | with `cert-manager-csi-driver`, both in namespace `cert-manager` |
| NetworkPolicy | enforced by the CNI, or sandboxes are not isolated from the network |
| Node.js | 24 or later, for `deploy/up.sh` |
| Docker | builds the agent image |
| Keys | one per model provider in the factory config |
| Optional | a VM runtime class such as Kata for sandboxes; Cilium to limit builds to the npm cache and allowed hosts |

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

Each factory file deploys to its own namespaces, Forgejo and certificate authority. Rerun `deploy/up.sh` after editing a factory file.

With `git: bare` in the factory file, `deploy/up.sh` runs `deploy/git-setup.sh <namespace>` instead of `deploy/forgejo-setup.sh`. It creates the bare `code` and `scenarios` repositories under `/data/git/factory` in `forgejo-0`, gives each an initial commit on `main` when it has none, and installs their update hooks from `deploy/hooks.ts`. Running it again changes nothing.

After pulling a new version, reapply the shared policies before `deploy/up.sh`; an older `deploy/cluster.yaml` refuses pods the new launcher creates, such as the browser pod of an inspection:

```sh
kubectl apply -f deploy/cluster.yaml
deploy/up.sh factories/example.yaml
```

## Run locally

Each role runs as one process on `localhost`, with bare git repositories in place of Forgejo and Docker containers as sandboxes. `deploy/roles.ts` holds what both bindings share: roles, who may call each, and their settings.

| Command | Does |
|---|---|
| `/factory setup <factory.yaml>` | Writes a factory file from `factories/example.yaml`, named after the repository holding it, and git-ignores `.factory/` there |
| `/factory up <factory.yaml>` | Creates `.factory/<name>/` next to the factory file (repositories, prompts, agent data, logs) and starts every agent |
| `/factory status <factory.yaml>` | Each agent's process, URL and log |
| `/factory run <factory.yaml> <project>` | Starts `code.git` afresh from `<project>/base` or `<project>/seed` (empty without either), pushes its scenarios, sends its spec and prints the result JSON; `patch` names the integrated work as a diff under `.factory/<name>/runs/` |
| `/factory down <factory.yaml>` | Stops the agents and removes their sandboxes; data and the build cache volume stay, and `up` resumes durable work |
| `/factory destroy <factory.yaml>` | Runs `down`, then removes every container and Docker volume labelled for this factory (the build cache included) and deletes `.factory/<name>`; exits 1 if any step failed |

`/factory` is a slash command in `.claude/commands/factory.md`; without an agent, run `node deploy/local.ts` with the same arguments.

Locally, `image`, `sandbox.runtimeClass`, `sandbox.egress`, `sandbox.allowedHosts`, `sandbox.resources.requests` and extension `manifests/` are ignored.

## Configure a factory

Each factory is one YAML file in `factories/`; copy `factories/example.yaml`. Every file in `factories/` other than `example.yaml`, and a `factory.yaml` at the repository root, is git-ignored.

| Key | Meaning |
|---|---|
| `name` | Namespace of the agents; sandboxes run in `<name>-sandboxes` |
| `image` | Agent image |
| `git` | Optional git host on Kubernetes: `forgejo` (default) or `bare`, the bare git host `deploy/git-host.ts` in the agent image, stored under `/data/git/<owner>/<repo>.git`. Both run as StatefulSet `forgejo` behind the same proxy and addresses. Any other value is refused when the factory file is loaded |
| `roles.<role>.model` | `provider/model[:thinking]` for `orchestrator`, `planner`, `advisor` (optional), `designer` (optional), `coder`, `reviewer`, `judge`; a judge on a chat model answers Yes or No instead of reading label probabilities |
| `roles.judge.confidenceFloor` / `CONFIDENCE_FLOOR` | Optional number above 0.5 and below 1: the judge passes a scenario at or above this confidence and fails it at or below 1 minus it. Default `0.7`; any other value stops the judge at start-up |
| `review.merge` | Optional: `advisory` (default; findings never block) or `judge` (a review-judge model decides; slower). Any other value is refused when the factory file is loaded |
| `review.judgeModel` | Optional `provider/model[:thinking]` of the review judge in `judge` mode; defaults to `roles.reviewer.model` |
| `roles.<role>.replicas` | Coder pods; each works on one feature at a time |
| `roles.<role>.contextTokens` | Context size at which the agent compacts, for models that degrade before their window fills |
| `providerKeys` | Secret key name holding each provider's credential |
| `providers.<id>.baseUrl` | OpenAI-compatible endpoint of a provider outside pi-ai's catalog, such as a llama.cpp server; a role uses it as `<id>/<model id>`, and `providerKeys.<id>` names its key; every request carries the factory's namespace in `X-Caller-Namespace` |
| `providers.<id>.models` | Its models: `id`, `contextWindow`, `maxTokens`, optional `reasoning` |
| `sandbox.runtimeClass` | Runtime class for sandbox pods; omit for the cluster default |
| `sandbox.egress` | `cilium`: builds reach only the factory's npm cache and `allowedHosts`; `open`: builds reach any HTTPS host |
| `sandbox.allowedHosts` | Extra HTTPS hosts build pods may reach under `cilium`, e.g. a language's package registry; `open` already allows any HTTPS host |
| `sandbox.buildImage` (required), `runImage` | Build image; the app runs in `runImage`, or in the build image when omitted |
| `sandbox.fetchImage` (required) | Image of the pod that fetches the commit's source before the build |
| `sandbox.ttlSeconds` (required) | Seconds a sandbox lives before it is removed |
| `sandbox.browserImage` | Headless browser image for the screenshots and axe-core checks of briefs with a `ui` or `ux` review: the reviewers see them, and critical or serious axe-core violations send the feature back to its coder (default `mcr.microsoft.com/playwright:v1.57.0-noble`) |
| `sandbox.buildCommand`, `runCommand` | Default build and start commands; a repository overrides them with `factory/build` and `factory/run` |
| `sandbox.mutationCommand` | Optional shell command run after a feature's build passes, with `$CHANGED_FILES` naming a file that lists the paths the feature changed relative to the integration branch; its exit status fails the build. Unset or `""`: no mutation run. The Node extension runs Stryker over changed JavaScript and TypeScript files |
| `sandbox.env` | Environment variables for build and run pods; `PORT` stays the factory's. A value may name `${NPM_REGISTRY}` (the factory's npm cache, Kubernetes only) or `${BUILD_CACHE}` (a directory every build of the factory shares, build pods only: a Docker volume locally, the claim `build-cache` in `<name>-sandboxes` on Kubernetes); an entry naming one the target lacks is left out |
| `sandbox.resources` | Kubernetes `resources` for sandbox pods; default 250m/256Mi requested, 2 CPUs/2Gi limit; locally only `limits.cpu` and `limits.memory` apply |
| `sandbox.buildDeadlineSeconds` | Seconds a sandbox build, the repository's tests included, may run; default 1800 |
| `humanTimeoutSeconds` / `HUMAN_TIMEOUT_SECONDS` | Optional seconds the orchestrator waits for a person to answer an `unsure` verdict; default `0` (no waiting: the feature stops at once), set it to opt into waiting. The wait restarts once, when the question is first listed by `GET /questions` |
| `quota` / `QUOTA` | Optional spend limits: `{windowHours?: number (default 5), usd?: number, providers?: {<providerId>: {usd?, tokens?, windowHours?}}}`. `usd` limits the whole factory over `windowHours` and pauses every provider; a provider's limits pause that provider, over its own `windowHours` (default: the block's); `tokens` is input plus output. A limit is reached when the total is `>=` it. Loading refuses a non-positive number, an unknown key and a provider absent from `providerKeys`, naming the key (`quota.providers.unknown`). Without the block nothing is limited. The orchestrator gets the block as JSON in `QUOTA` |
| `ORCHESTRATOR_URL` | Set by both bindings for every role with a model (planner, coder, judge, reviewer, designer): the orchestrator's address, where they call `GET /quota/wait` and `POST /quota/spend`. The orchestrator lists each of those roles in its `CALLERS`. Not configurable; no network policy restricts agent traffic |
| `extensions` | Extension directories, relative to the factory file (its symlink target when `factories/<name>.yaml` links into a project repo), applied in order; see [Extensions](#extensions) |

## Extensions

An extension adds a language stack, or one project's specifics, to a factory without changing the core. Core code names no language; `extensions/` ships Node.js, Python, Go, Rust and Zig stacks, and a factory lists one or another:

| Path | Effect |
|---|---|
| `extension.yaml` | `name` (lowercase letters, digits, dashes) and an optional `sandbox` block with any `sandbox.*` key; the factory file's own `sandbox` keys win, `env` and `allowedHosts` add up |
| `prompts/<role>.md` | Appended to that role's prompt, e.g. `coder.md`, `planner.md`, `reviewer-code.md` |
| `manifests/*.yaml` | Applied with the factory; `${AGENTS_NAMESPACE}` and `${SANDBOX_NAMESPACE}` are replaced |
| `tools/*.ts` | Agent tools: a default export `(context) => Extension` from `@earendil-works/pi-durable`, plus an optional `export const roles = ['coder']`; `context` holds `role` and `podName`. A tool imports only packages the agent image has |
| `tools/*.ts` exporting `gates` | Stack checks of type `Gates` (`agent/gates.ts`), registered in every agent role: `skeletonFile(path, content)` and `brief(text)` return a refusal or `undefined`; `push({ show, base, integration })` returns `{ problems, notes, added }`, where problems refuse the push, notes reach the coder and `added` names the dependencies the branch adds; a push adding one the brief does not name is refused |
| `test/*.test.ts` | The extension's own tests; not mounted |

```yaml
extensions: [../extensions/node, ../../my-project/factory/extension]
```

| Shipped | Stack |
|---|---|
| `extensions/node` | `node:26-alpine`; `npm install && npm test`; `node server.js`; Stryker mutation run; `server.js` + `package.json` skeleton rules; refuses a changed `scripts.test` or a changed version of an existing dependency; lists added dependencies |
| `extensions/python` | `python:3.15.3-slim`; venv, `pip install -r requirements.txt`, `pytest`; `app.py`; mutmut run; `app.py` + pinned `requirements.txt` skeleton rules; refuses a changed version or an unpinned requirement; lists added dependencies |
| `extensions/go` | `golang:1.27.5-alpine`; `go vet`, `go test ./...`, `go build`; the root `main` package; gremlins run; `main.go` + `go.mod` skeleton rules; refuses a changed module version or an added `replace`; lists added modules |
| `extensions/rust` | `rust:1.100.1-alpine`; `cargo build --release && cargo test --release`; the binary in `target/release`; cargo-mutants run; `src/main.rs` + `Cargo.toml` skeleton rules; refuses a changed dependency version; lists added dependencies |
| `extensions/zig` | `alpine:3.25` plus Zig 0.17.1 downloaded with a pinned checksum into the build cache; `zig build test`, `zig build -Doptimize=ReleaseSafe`; the executable in `zig-out/bin`; no mutation run; `src/main.zig` + `build.zig` skeleton rules; refuses a changed dependency hash in `build.zig.zon`; lists added dependencies |

The project builds and loads any image its extension names, such as a build image, into the cluster, like the agent image.

## Run a specification

The bench scripts (`orchestrator.sh`, `project.sh`, `push-scenarios.sh`) detect the git host from the `forgejo` StatefulSet (`bench/git-host.sh`): when its container runs `deploy/git-host.ts` they reset the code repository and push scenarios with plain git through `kubectl exec forgejo-0` on the bare repositories, otherwise through Forgejo.

`bench/orchestrator.sh` pushes a spec's scenarios to the factory's Forgejo, sends the spec to its orchestrator and appends one JSON line of results:

```sh
FACTORY=factory bench/orchestrator.sh app results.jsonl 1
```

| Spec | Features |
|---|---|
| `bench/specs/app` | greet, counter, todos in one `server.js`; exercises merge conflicts |
| `bench/specs/hard` | calc, csv, inventory as separate apps |
| `bench/specs/toolbox` | slugify, celsius, wordcount as separate apps |
| `bench/specs/ui` | a feedback form page; exercises the designer and the ui and ux reviews' browser evidence (set `roles.designer`) |

Each rep deletes the `code` repository and recreates it with `deploy/forgejo-setup.sh`, so its coders start from a new `main`. To compare models, deploy one factory per model set and run the same spec on each.

## Build a project

`bench/project.sh` replaces the code repository's `main` with `<project>/seed`, deletes `integration`, pushes the project's scenarios, sends its spec to the orchestrator and prints the result. `<project>` is a name under the git-ignored `projects/` or a directory path, absolute or relative to the current directory:

```sh
FACTORY=factory bench/project.sh my-project
```

| Project entry | Holds |
|---|---|
| `spec.md` | The specification sent to the orchestrator |
| `scenarios/<set>/*.json` | Hidden acceptance scenarios, one set per feature |
| `seed/` | The starting code, committed as the new `main` |
| `prepare.sh` | Optional; runs with the seed copy's directory as its argument before the commit |
| `base` | Local only; `<repository> <commit>`: `main` becomes that commit with its history, in place of `seed/`; a relative path resolves from the project |
| `instance_id` | Local only; a SWE-bench instance id: the run also writes `prediction.jsonl` beside the patch |

## Factories view

One page for the whole cluster: every factory as a diagram of its pods, with the calls between them drawn while they run.

| Drawn | Source |
|---|---|
| Boxes, ready or not | Pods of every namespace labelled `factory.example/agents`, and of its sandbox namespace |
| Moving wires | Calls in flight: the `calling` and `called` log lines of the agents (`agent/telemetry.ts`) |
| Flashes | Model calls, tool calls and served requests in the agent logs |
| Features list, top left | Features of the latest run, newest on top: passed (delivered and integrated) in green, failed, blocked or never started in red, with a tally below; hovering one shows its branch, commit and outcome. From the orchestrator's `feature settled` log lines |
| Status square, top right | Yellow while a command runs; red after a refused or failed command or with an agent stopped; green with every agent running; empty with none. Hovering shows each agent's state (pid and URL locally), then the latest command started from the page and its last 12 output lines |
| Buttons, top right | Local factories only: `up`, `run` on a project from `projects/` or `bench/specs/`, `down` and `destroy` (second click within 5 s) per factory, and `setup` for a new `factory.yaml` or `factories/<name>.yaml` in the page header. They run `deploy/local.ts`; `up` and `run` are refused while a command runs, `down` and `destroy` never are |

On Kubernetes:

1. Deploy it, once per cluster:

   ```sh
   kubectl apply -k viewer/
   ```

2. Deploy or redeploy each factory with `deploy/up.sh`, which grants the view that factory's pods and agent logs.
3. Find the address of its LoadBalancer Service and open port 8091:

   ```sh
   kubectl -n factory-viewer get service viewer
   ```

Locally, the factories of `deploy/local.ts` declared in a repository (`factory.yaml`, `factories/*.yaml`) get the same view, their processes as pods and their Docker containers as sandboxes:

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

## Benchmarks

| Script | Measures |
|---|---|
| `FACTORY=<name> bench/run.sh <results> <reps> <model>...` | Coder models on the cases in `bench/cases` |
| `bench/orchestrator.sh <spec> <results> <reps>` | Orchestrator models on a whole spec; see [Run a specification](#run-a-specification) |
| `node bench/swebench.ts <instance_id> [dataset]` | Prepares a SWE-bench instance as a project; writes the `projects/swe-<id>` directories |
| `FACTORY=<name> bench/planner.sh <results> <reps> <spec>...` | The deployed planner model on specs: time, cost, feature names and brief parts |
| `bench/tool-calls.ts` | Tool-call accuracy on `bench/tool-cases.ts` |
| `bench/score.ts`, `bench/score-orchestrator.ts` | Pass rate, rounds, time and cost from a results file |
| `node bench/reviewer.ts <label> <reps> --model <provider/model[:thinking]> [--types code,ux,ui,safety] [--cases a,b] [--merge judge] [--judge-model <provider/model[:thinking]>]` | Reviewer model on the cases in `bench/review-cases`: one JSON line per case, rep and type (caught, false block, seconds, cost); with `--merge judge`, which adds the review-judge pass, one line per case and rep after merging as the reviewer service does (blocked, caught, clean block, seconds, cost) |
| `node bench/score-reviewer.ts <file.jsonl>...` | Recall, false-block rate, median time and mean cost per review type and model |

### Reference timings

`bench/specs/toolbox` (three features, three coders), seconds per specification, median of three interleaved runs on one machine:

| Configuration | Seconds |
|---|---|
| `review.merge: advisory` (default) | 54 |
| `review.merge: judge` | 56 |

Judge mode puts the review on the delivery path: about 4 s per feature of review wait, and a rework when the judge rejects. Where the time goes: plan 11, briefs 10, coder 13, build and judge 3, merge 2–3, final re-judge 4, closing report 4–6. Compare runs only on the same machine; the same commit varied by 10 s between days.

## Develop

```sh
npm ci
npm run check
npm test
```

## Limits

- `bench/swebench.ts` needs arm64 SWE-bench images and the Python `swebench` package.
- One orchestrator: specifications run one at a time.
- Coders cannot run code; every check happens in a sandbox.
- Apps must follow the runtime contract: port 8080, and the language extension's build and run commands or the repository's `factory/build` and `factory/run`.
- A factory needs a language extension, or its own `sandbox.buildImage`, `buildCommand` and `runCommand`.
- A feature's build ends with `sandbox.mutationCommand` when the factory sets one, over the files the feature changed relative to the integration branch. The Node extension mutates changed JavaScript and TypeScript files (not `server.js`, tests or `factory/`) with Stryker and fails under a 60% score, which needs the npm registry in the build image. Integration builds do not run it.
- The integrator re-checks a skeleton's paths only; the stack's skeleton rules run in the planner and orchestrator.
- A sandbox is keyed by SHA, so two builds of the same commit share one.
- The factories view has no login: whoever reaches its port sees pod, feature and model names. Its buttons answer only callers on the same machine.
- A command started from the factories view stops when the view does.
- Locally, builds reach any host and npm's public registry, and the app can reach the host's ports; agents still refuse callers without the token.
- One local factory per name: `up` refuses while its agents run.
- `bench/*.sh` drive a Kubernetes factory only; locally, `/factory run` sends one project.

## License

[MIT](LICENSE)
