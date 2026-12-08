# ai-factory

A software factory on Kubernetes: give it a written specification, and LLM agents plan the features, code each one on its own branch, build and test it in an isolated sandbox, and merge it onto an always-green `integration` branch. An independent judge checks every feature against hidden acceptance scenarios that the coders never see.

```mermaid
flowchart LR
  spec[Specification] --> orchestrator
  orchestrator -- brief --> coder
  coder -- push branch --> forgejo[(Forgejo)]
  orchestrator -- build SHA --> launcher
  launcher -- sandbox --> app[App under test]
  orchestrator -- verdict? --> judge
  judge -- scenarios --> app
  orchestrator -- merge, promote --> integrator
  integrator -- candidate, integration --> forgejo
```

## Agents

| Agent | Does | Model | Source |
|---|---|---|---|
| Orchestrator | Splits the specification into features, writes the briefs, delivers each feature, then integrates them | Claude Opus, low effort | `agent/orchestrator.ts` |
| Coder | Implements one feature on `agents/<pod>/<feature>`, test first; cannot run anything | Claude Haiku, medium (3 replicas) | `agent/coder.ts` |
| Fast coder | Same as coder; takes urgent work and rework after a failed first round | Claude Sonnet, medium (2 replicas) | `agent/coder-fast.yaml` |
| Advisor | Reviews the orchestrator's plan once before delivery | DeepSeek | `agent/advisor.ts` |
| Judge | Runs a feature's acceptance scenarios against its sandbox | Jev | `agent/judge.ts` |
| Integrator | Merges delivered branches, promotes green candidates; no LLM | none | `agent/integrator.ts` |
| Launcher | Builds and starts a SHA in the `sandboxes` namespace | none | `launcher/launcher.ts` |

## How a feature lands

1. A coder pushes the feature branch.
2. The launcher builds it (`npm install && npm test`, or `factory/build`) and starts it (`node server.js` on port 8080, or `factory/run`).
3. The judge replays the feature's scenarios; failures go back to the coder, up to 3 rounds.
4. The integrator merges the branch onto `integration` as a candidate ref under `refs/candidates/`.
5. The candidate is built and tested; only a green candidate is fast-forwarded onto `integration`.
6. A conflict or a broken build goes back to a coder, who merges `integration` and resolves it.
7. The judge rechecks every integrated feature on the final build.

## Security model

| Boundary | Enforcement |
|---|---|
| Agent identity | mTLS certificates from cert-manager's CSI driver, one per pod, checked by admission policy (`deploy/agents.yaml`) |
| Branch ownership | Forgejo push rules: a coder pushes only `agents/<its pod>/**`; only the integrator pushes `integration` |
| Hidden scenarios | Only the judge can read the `scenarios` repository |
| Untrusted builds | Sandboxes run in their own namespace; the build phase reaches only the package registry (`deploy/sandboxes.yaml`) |

## Requirements

| Need | Version or note |
|---|---|
| Kubernetes | k3s tested; one node |
| CNI | Cilium (sandbox egress policy) |
| cert-manager | with `cert-manager-csi-driver` |
| Node.js | 24 or later, for local checks |
| Docker | builds the agent image (`linux/amd64`) |
| Keys | Claude subscription token, DeepSeek and Typesafe API keys |

## Deploy

1. Create the namespaces, CA, policies and Forgejo:

   ```sh
   kubectl apply -f deploy/agents.yaml -f deploy/sandboxes.yaml -f deploy/forgejo.yaml
   ```

2. Deploy the launcher:

   ```sh
   kubectl apply -k launcher
   ```

3. Build the agent image and import it on the node; pods use `imagePullPolicy: Never`:

   ```sh
   docker build --platform linux/amd64 -f agent/Dockerfile -t ai-factory/agent:dev .
   docker save ai-factory/agent:dev | ssh <node> 'sudo k3s ctr images import -'
   ```

4. Fill in the keys; `.env` is git-ignored and becomes the `factory-keys` Secret:

   ```sh
   cp .env.example .env
   ```

5. Deploy the agents:

   ```sh
   kubectl apply -k .
   ```

6. Create one Forgejo user per agent pod, the repositories and their push rules:

   ```sh
   deploy/forgejo-setup.sh coder-0 coder-1 coder-2 coder-fast-0 coder-fast-1 integrator-0 judge-0 launcher-0 orchestrator-0
   ```

## Run a specification

`bench/orchestrator.sh` pushes a spec's scenarios to Forgejo, sends the spec to the orchestrator and appends one JSON line of results:

```sh
bench/orchestrator.sh app results.jsonl 1 anthropic/claude-haiku-5-5:medium anthropic/claude-opus-5-5:low
```

| Spec | Features |
|---|---|
| `bench/specs/app` | greet, counter, todos in one `server.js`; exercises merge conflicts |
| `bench/specs/hard` | calc, csv, inventory as separate apps |
| `bench/specs/toolbox` | slugify, celsius, wordcount as separate apps |

Before a new run, delete `integration` in the `code` repository: coders start from it when it exists.

## Benchmarks

| Script | Measures |
|---|---|
| `bench/run.sh <results> <reps> <model>...` | Coder models on the cases in `bench/cases` |
| `bench/orchestrator.sh` | Orchestrator models on a whole spec |
| `bench/tool-calls.ts` | Tool-call accuracy on `bench/tool-cases.ts` |
| `bench/score.ts`, `bench/score-orchestrator.ts` | Pass rate, rounds, time and cost from a results file |

## Develop

```sh
npm ci
npm run check
npm test
```

## Limits

- Experimental: tested on one single-node k3s cluster.
- One orchestrator: specifications run one at a time.
- Coders cannot run code; every check happens in a sandbox.
- Apps must follow the runtime contract: port 8080, `server.js` at the root, `npm test`.
- A sandbox is keyed by SHA, so two builds of the same commit share one.
