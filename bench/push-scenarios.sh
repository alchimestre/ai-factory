#!/usr/bin/env bash
# Usage: FACTORY=<namespace> bench/push-scenarios.sh <set> <scenario.json>...   e.g. bench/push-scenarios.sh bench-greet bench/cases/bench-greet/scenarios/*.json
# Uploads the files to <set>/ in the scenarios repo; existing files are replaced.
# The scenarios commit is built here and delivered as a git bundle through `kubectl exec` into the git host pod.
set -euo pipefail
ns=${FACTORY:?set FACTORY to the factory namespace}
. "$(dirname "$0")/git-host.sh"
set_name=$1
shift

repo=$GIT_HOST_BARE_ROOT/scenarios.git
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
# An empty or missing main starts the history here.
if kubectl -n "$ns" exec forgejo-0 -c forgejo -- git -C "$repo" bundle create - main > "$work/current.bundle" 2>/dev/null < /dev/null; then
  git clone -q -b main "$work/current.bundle" "$work/tree"
else
  git init -q -b main "$work/tree"
fi
mkdir -p "$work/tree/$set_name"
for file in "$@"; do cp "$file" "$work/tree/$set_name/$(basename "$file")"; done
git -C "$work/tree" add --all
git -C "$work/tree" -c user.name=factory -c user.email=factory@factory.invalid -c commit.gpgsign=false commit -q --allow-empty -m "test: add bench scenarios to $set_name"
git -C "$work/tree" bundle create -q "$work/push.bundle" main
kubectl -n "$ns" exec -i forgejo-0 -c forgejo -- sh -c "cat > /tmp/scenarios.bundle && git -C $repo fetch -q --force /tmp/scenarios.bundle refs/heads/main:refs/heads/main; status=\$?; rm -f /tmp/scenarios.bundle; exit \$status" < "$work/push.bundle"
echo "pushed $# scenarios to $set_name"
