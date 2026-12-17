#!/usr/bin/env bash
# Usage: FACTORY=<namespace> bench/project.sh <project>   e.g. bench/project.sh my-project, or bench/project.sh ../other-repo/factory
# Replaces the code repo's main with <project>/seed (plus prepare.sh's output), drops integration,
# uploads the hidden scenarios, then sends the spec to the orchestrator and prints its result JSON.
set -euo pipefail
ns=${FACTORY:?set FACTORY to the factory namespace}
here=$(cd "$(dirname "$0")" && pwd)
project_dir="$here/../projects/$1"
[ -d "$project_dir/seed" ] || project_dir=$1
[ -d "$project_dir/seed" ] || { echo "no project with a seed/ directory at $1" >&2; exit 1; }
project_dir=$(cd "$project_dir" && pwd)
. "$here/git-host.sh"
forgejo=(kubectl -n "$ns" exec -i forgejo-0 -c forgejo --)
# Runs a command in the git host pod: as the git user on Forgejo, as the pod's own user on the bare host.
if [ "$(git_host_kind "$ns")" = bare ]; then
  bare=$GIT_HOST_BARE_ROOT/code.git
  as_git() { "${forgejo[@]}" "$@"; }
else
  bare=/data/git/repositories/factory/code.git
  as_git() { "${forgejo[@]}" su-exec git "$@"; }
fi
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT

cp -R "$project_dir/seed/." "$work"
[ -x "$project_dir/prepare.sh" ] && "$project_dir/prepare.sh" "$work"
git -C "$work" init -q -b main
git -C "$work" add --all
git -C "$work" -c user.name=factory -c user.email=factory@factory.invalid -c commit.gpgsign=false commit -q -m "chore: seed $(basename "$project_dir")"
git -C "$work" bundle create -q "$work/seed.bundle" main
# Written straight into the bare repository: branch protection closes main to every account.
as_git sh -c "cat > /tmp/seed.bundle && git -C $bare fetch -q --force /tmp/seed.bundle main:main && rm /tmp/seed.bundle" < "$work/seed.bundle"
as_git git -C "$bare" update-ref -d refs/heads/integration || true
# Coders resume a feature from its existing branch; one left by an earlier seed shares no history with the new main.
as_git sh -c "git -C $bare for-each-ref --format='delete %(refname)' refs/heads/agents | git -C $bare update-ref --stdin"

for set_dir in "$project_dir"/scenarios/*/; do
  "$here/push-scenarios.sh" "$(basename "$set_dir")" "$set_dir"*.json
done
kubectl -n "$ns" exec -i operator-0 -- node bench/orchestrator.ts < "$project_dir/spec.md"
