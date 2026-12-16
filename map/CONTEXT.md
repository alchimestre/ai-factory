# How to walk the map

Open a cluster's `_index.md`, read the one-line cards, open only the card you need. Every card cites source as `path:line`; when a card and the code disagree, the code wins and the card is wrong.

## Universes

| Universe | Meaning |
|---|---|
| live | in force; implement and cite against these |
| leftover | still present, not the main path |
| ghost | named but not wired; do not implement against these |

## Status

`stub` frontmatter only. `verified` needs a date, a commit and citations. `stale` is allowed. Rebuild an index after a batch: `python3 -I _tools/index.py objects/<cluster>`.

## Outside the tree

What points into the repository from outside is listed in [effects/CONTEXT.md](effects/CONTEXT.md).
