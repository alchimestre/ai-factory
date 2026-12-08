#!/usr/bin/env bash
# Usage: FACTORY=<namespace> bench/push-scenarios.sh <set> <scenario.json>...   e.g. bench/push-scenarios.sh bench-greet bench/cases/bench-greet/scenarios/*.json
# Uploads the files to <set>/ in the scenarios repo as the factory account, through the Forgejo pod; existing files are replaced.
set -euo pipefail
ns=${FACTORY:?set FACTORY to the factory namespace}
set_name=$1
shift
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
