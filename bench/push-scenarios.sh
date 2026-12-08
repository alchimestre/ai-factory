#!/usr/bin/env bash
# Usage: bench/push-scenarios.sh
# Uploads each case's scenarios to the scenarios repo as the factory account, through the Forgejo pod.
set -euo pipefail
cd "$(dirname "$0")/cases"
forgejo=(kubectl -n agents exec -i forgejo-0 -c forgejo --)
password=$(openssl rand -hex 16)
"${forgejo[@]}" su-exec git forgejo admin user change-password --username factory --password "$password" --must-change-password=false >/dev/null
for file in */scenarios/*.json; do
  target="${file%%/*}/$(basename "$file")"
  body=$(jq -n --arg content "$(base64 < "$file")" --arg message "test: add bench scenario $target" '{content: $content, message: $message, branch: "main"}')
  printf '%s' "$body" | "${forgejo[@]}" curl -sf -u "factory:$password" -X POST -H 'Content-Type: application/json' --data-binary @- \
    "http://127.0.0.1:3000/api/v1/repos/factory/scenarios/contents/$target" >/dev/null && echo "pushed $target"
done
