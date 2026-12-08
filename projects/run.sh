#!/usr/bin/env bash
# Usage: FACTORY=<namespace> projects/run.sh <project>   e.g. projects/run.sh dashboard
# Replaces the code repo's main with projects/<project>/seed (plus prepare.sh's output), drops integration,
# uploads the hidden scenarios, then sends the spec to the orchestrator and prints its result JSON.
set -euo pipefail
ns=${FACTORY:?set FACTORY to the factory namespace}
here=$(cd "$(dirname "$0")" && pwd)
project_dir="$here/$1"
forgejo=(kubectl -n "$ns" exec -i forgejo-0 -c forgejo --)
bare=/data/git/repositories/factory/code.git
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT

cp -R "$project_dir/seed/." "$work"
[ -x "$project_dir/prepare.sh" ] && "$project_dir/prepare.sh" "$work"
git -C "$work" init -q -b main
git -C "$work" add --all
git -C "$work" -c user.name=factory -c user.email=factory@factory.invalid -c commit.gpgsign=false commit -q -m "chore: seed $1"
git -C "$work" bundle create -q "$work/seed.bundle" main
# Written straight into the bare repository: branch protection closes main to every account.
"${forgejo[@]}" su-exec git sh -c "cat > /tmp/seed.bundle && git -C $bare fetch -q --force /tmp/seed.bundle main:main && rm /tmp/seed.bundle" < "$work/seed.bundle"
"${forgejo[@]}" su-exec git git -C "$bare" update-ref -d refs/heads/integration || true

for set_dir in "$project_dir"/scenarios/*/; do
  "$here/../bench/push-scenarios.sh" "$(basename "$set_dir")" "$set_dir"*.json
done
kubectl -n "$ns" exec -i operator-0 -- node bench/orchestrator.ts < "$project_dir/spec.md"
