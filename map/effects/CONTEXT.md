# Effects

If you change the thing in the left column, open the cards in the right column. Each row comes from that object card's *If you change this* Hits list. The object card names what does not move.

| If you change | Open |
|---|---|
| `advisorExtension`, `shouldUseAdvisor`, `askForCall`, `askModel`, or the `report_issues` shape | [advisor](../objects/roles/advisor.md); [review](../processes/review.md), [plan](../processes/plan.md) |
| the coder's git tool set, `FEATURE_PATTERN`, `runGit`, `INTEGRATION`, or `sendMessage` | [coder](../objects/roles/coder.md); [code](../processes/code.md), [deliver](../processes/deliver.md) |
| `HEADINGS`, `TOKENS`, or `DESIGNER_TIMEOUT_MS` (design checks and wait) | [designer](../objects/roles/designer.md); [plan](../processes/plan.md) |
| `agent/integrator.ts` routes, `freshBase`/`gitIn`, `SKELETON_COMMIT_SUBJECT`, or the merge status strings | [integrator](../objects/roles/integrator.md); [deliver](../processes/deliver.md), [review](../processes/review.md), [plan](../processes/plan.md), [code](../processes/code.md) |
| the verdict response shape, `parseScenario` required fields, or `CONFIDENCE_FLOOR` | [judge](../objects/roles/judge.md); [deliver](../processes/deliver.md) |
| `agent/operator.ts`, `agent/operator-questions.ts`, the `/questions` route, or `ORCHESTRATOR_URL` | [operator](../objects/roles/operator.md) |
| `deliverPlan`'s `PlanDeps`, `storePlan`/`briefFor`, the integrator route paths, the `deliver_plan` tool name, or the round loop | [orchestrator](../objects/roles/orchestrator.md); [plan](../processes/plan.md), [code](../processes/code.md), [review](../processes/review.md), [deliver](../processes/deliver.md), [inspect](../processes/inspect.md) |
| the planner's tools, the `Outline` heading, or the `REVIEW_NAMES` enum | [planner](../objects/roles/planner.md); [plan](../processes/plan.md) |
| `REVIEW_NAMES`, a `reviewer-<type>.md` prompt, the `Review` shape, or `parseReviewMerge` | [reviewer](../objects/roles/reviewer.md); [review](../processes/review.md), [inspect](../processes/inspect.md) |
| the inspection budgets, `MAX_PATHS`, `inspectionStatus`, or `inspectionEgress` | [browser-inspection](../objects/runtime/browser-inspection.md); [inspect](../processes/inspect.md) |
| `Violation` or `Inspection` fields, `blockingViolations`, or `parseEvidence` refusals | [evidence](../objects/runtime/evidence.md); [inspect](../processes/inspect.md), [review](../processes/review.md) |
| the launcher's control routes, status codes, body shapes, `nextAction`, or `observe` | [launcher](../objects/runtime/launcher.md); [inspect](../processes/inspect.md), [deliver](../processes/deliver.md) |
| `GATE_SCRIPTS` or `agent/gitleaks.toml` | [push-gate](../objects/runtime/push-gate.md); [code](../processes/code.md) |
| the sandbox label value, port constants, `nextAction`, `sandboxStatus`, `observe`, or policy shapes | [sandbox](../objects/runtime/sandbox.md); [deliver](../processes/deliver.md), [inspect](../processes/inspect.md) |
| label keys, the cert volume shape, the agent workload kind, CA names, sandbox pod fields in `deploy/cluster.yaml`, or the launcher service account | [cluster-policies](../objects/deploy/cluster-policies.md) |
| label constants, launcher env names, pod and service DNS names, the sandbox namespace name, `EXTENSIONS_DIR`, or agent pod hardening | [factory-render](../objects/deploy/factory-render.md) |
| Forgejo names, role prefixes, repo and branch names, the reverse-proxy settings, port 3000, or the `agent_pods` filter | [forgejo](../objects/deploy/forgejo.md); [code](../processes/code.md), [deliver](../processes/deliver.md) |
| `NPM_CACHE_PORT`, the `build` and `inspect` phase labels, the `app: npm-cache` pod label, the npm host name, or the storage path | [npm-cache](../objects/deploy/npm-cache.md); [deliver](../processes/deliver.md), [inspect](../processes/inspect.md) |
| `SANDBOX_LABEL`, `FACTORY_SELECTOR`, the log line fields read by `applyLine`, or `commands.ts` | [viewer](../objects/viewer/viewer.md) |

## Outside the tree

- `architecture.svg`: changes with any role, call or service (rule in the root `AGENTS.md`).
- `README.md`: the Kubernetes deploy and viewer sections must match the deploy files; it embeds `architecture.svg` and names the agent identity.
- `.github/workflows/ci.yml`: the `check` job runs `npm run check` and `npm test`, and the `audit` job runs `osv-scanner` on `package-lock.json`. Changes to the test command, Node version or lockfile name change it.
- `.githooks/pre-commit`: active only with `git config core.hooksPath .githooks`. Changes to its rendering step must match `architecture.svg`.
- `.claude/commands/factory.md`: runs `node deploy/local.ts` with the subcommands `setup`, `up`, `down`, `status`, `destroy` and `run`. A renamed subcommand breaks it.
