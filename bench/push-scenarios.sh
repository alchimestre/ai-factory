#!/usr/bin/env bash
# Usage: FACTORY=<namespace> bench/push-scenarios.sh <set> <scenario.json>...   e.g. bench/push-scenarios.sh bench-greet bench/cases/bench-greet/scenarios/*.json
# Uploads the files to <set>/ in the scenarios repo as the factory account, through the Forgejo pod; existing files are replaced.
# With the bare git host, the scenarios commit is built here and delivered as a git bundle through `kubectl exec`.
set -euo pipefail
ns=${FACTORY:?set FACTORY to the factory namespace}
. "$(dirname "$0")/git-host.sh"
set_name=$1
shift

push_bare() {
  local repo=$GIT_HOST_BARE_ROOT/scenarios.git work file
  work=$(mktemp -d)
  trap 'rm -rf "$work"' RETURN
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
}

if [ "$(git_host_kind "$ns")" = bare ]; then
  push_bare "$@"
  echo "pushed $# scenarios to $set_name"
  exit 0
fi

forgejo=(kubectl -n "$ns" exec -i forgejo-0 -c forgejo --)
password=$(openssl rand -hex 16)
"${forgejo[@]}" su-exec git forgejo admin user change-password --username factory --password "$password" --must-change-password=false >/dev/null
for file in "$@"; do
  target="$set_name/$(basename "$file")"
  url="http://127.0.0.1:3000/api/v1/repos/factory/scenarios/contents/$target"
  sha=$("${forgejo[@]}" curl -s -u "factory:$password" "$url?ref=main" | jq -r '.sha // empty')
  body=$(jq -n --arg content "$(base64 < "$file")" --arg message "test: add bench scenario $target" --arg sha "$sha" \
    '{content: $content, message: $message, branch: "main"} + (if $sha == "" then {} else {sha: $sha} end)')
  printf '%s' "$body" | "${forgejo[@]}" curl -sf -u "factory:$password" -X "$([ -n "$sha" ] && echo PUT || echo POST)" \
    -H 'Content-Type: application/json' --data-binary @- "$url" >/dev/null
done
echo "pushed $# scenarios to $set_name"
