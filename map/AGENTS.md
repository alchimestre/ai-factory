# Map of the factory

Cards that say what each part of this repository is and what else moves when it changes. The source stays the truth: cards cite it.

## Where things live

| Folder | What it holds |
|---|---|
| `objects/roles/` | the agents: orchestrator, planner, coder, reviewer, judge, designer, integrator, advisor, operator |
| `objects/runtime/` | launcher, sandbox, browser inspection, push gate, evidence |
| `objects/deploy/` | cluster policies, factory render, npm cache, git host |
| `objects/viewer/` | the live viewer |
| `processes/` | the five movements (plan, code, review, deliver, inspect) and their steps |
| `../extensions/` | shipped language stacks (`node`, `python`, `go`, `rust`, `zig`): sandbox settings, prompt additions, `gates` checks; core code names no language |
| `effects/` | `CONTEXT.md`: if you change X, open these cards |
| `_templates/` | blank object and process cards |
| `_tools/` | `index.py` rebuilds each `_index.md`; `links.py` checks every link |

## Route by what you are doing

| If you are | Go to |
|---|---|
| asking what a part is | `objects/<cluster>/_index.md`, then the card |
| about to change something | `effects/CONTEXT.md`, then the card's *If you change this* |
| learning the vocabulary | [CONTEXT.md](CONTEXT.md) |

## Names

Product word and file name differ: *factory* = one `factories/*.yaml` deployed as its own namespaces; *sandbox* = one pod set per commit; *feature* = one unit of the plan with a brief, a branch and scenarios.
