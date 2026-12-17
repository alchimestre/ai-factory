#!/usr/bin/env bash
# Usage: deploy/git-setup.sh <namespace>
# Creates the bare code and scenarios repositories in forgejo-0 (with an initial commit on main) and installs their update hooks.
# Safe to run again: an existing main is never rewritten.
set -euo pipefail
if [ $# -lt 1 ] || [ -z "$1" ]; then
  echo "Usage: $0 <namespace>" >&2
  exit 1
fi
ns=$1
here=$(cd "$(dirname "$0")" && pwd)
data=${GIT_DATA:-/data/git} # GIT_DATA is a test hook: the tests point it at a temporary directory

init_repo='
dir=$1
[ -d "$dir" ] || git init --bare -b main "$dir" >/dev/null
if ! git -C "$dir" rev-parse -q --verify refs/heads/main >/dev/null; then
  tree=$(git -C "$dir" hash-object -t tree -w /dev/null)
  commit=$(GIT_AUTHOR_NAME=factory GIT_AUTHOR_EMAIL=factory@localhost GIT_COMMITTER_NAME=factory GIT_COMMITTER_EMAIL=factory@localhost git -C "$dir" commit-tree "$tree" -m "Initial commit")
  git -C "$dir" update-ref refs/heads/main "$commit"
fi
'

for pair in code:CODE_HOOK scenarios:SCENARIOS_HOOK; do
  repo=${pair%%:*} hook=${pair##*:}
  dir=$data/factory/$repo.git
  kubectl -n "$ns" exec forgejo-0 -c forgejo -- sh -c "$init_repo" sh "$dir"
  node -e 'import(require("path").resolve(process.argv[1], "hooks.ts")).then((m) => process.stdout.write(m[process.argv[2]]))' "$here" "$hook" |
    kubectl -n "$ns" exec -i forgejo-0 -c forgejo -- sh -c 'cd "$1" && cat > hooks/update.tmp && chmod +x hooks/update.tmp && mv hooks/update.tmp hooks/update' sh "$dir"
done
