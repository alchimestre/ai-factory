#!/usr/bin/env bash
# Usage: deploy/forgejo-setup.sh <factory-namespace>
# Creates the admin account, one Forgejo user per agent pod, the code and scenarios repos, and their protection rules.
# Run it again after changing a replica count: a coder pod without a user cannot check out or push.
# Rules are recreated on every run because Forgejo picks the oldest matching glob rule.
set -euo pipefail

OWNER=factory
RULE_ORDER_GAP_SECONDS=1.1

main() {
  [ $# -eq 1 ] || { echo "usage: $0 <factory-namespace>" >&2; exit 2; }
  FORGEJO=(kubectl -n "$1" exec -i forgejo-0 -c forgejo --)
  local pods
  pods=$(agent_pods "$1")
  forgejo_cli user list --admin | awk '{print $2}' | grep -qx "$OWNER" ||
    forgejo_cli user create --admin --username "$OWNER" --email "$OWNER@factory.invalid" --random-password --must-change-password=false >/dev/null
  ADMIN_PASSWORD=$(openssl rand -hex 16)
  forgejo_cli user change-password --username "$OWNER" --password "$ADMIN_PASSWORD" --must-change-password=false >/dev/null
  ensure_repo code
  ensure_repo scenarios
  for pod in $pods; do
    ensure_user "$pod"
    grant_access "$pod"
  done
  # shellcheck disable=SC2086
  protect_code $pods
  protect_scenarios
}

forgejo_cli() { "${FORGEJO[@]}" su-exec git forgejo admin "$@"; }

api() {
  local method=$1 path=$2 body=${3:-}
  printf '%s' "$body" | "${FORGEJO[@]}" curl -sf -u "$OWNER:$ADMIN_PASSWORD" -X "$method" \
    -H 'Content-Type: application/json' --data-binary @- "http://127.0.0.1:3000/api/v1$path"
}

role_of() { echo "${1%-*}"; }

agent_pods() {
  kubectl -n "$1" get statefulsets -o json |
    jq -r '.items[] | select(.metadata.name != "forgejo" and .metadata.name != "operator") | .metadata.name as $name | range(.spec.replicas) | "\($name)-\(.)" | select(. != "npm-cache-0")'
}

ensure_user() {
  forgejo_cli user list | awk '{print $2}' | grep -qx "$1" && return
  forgejo_cli user create --username "$1" --email "$1@factory.invalid" --random-password --must-change-password=false >/dev/null
}

ensure_repo() {
  api GET "/repos/$OWNER/$1" >/dev/null 2>&1 && return
  api POST /user/repos "{\"name\":\"$1\",\"private\":true,\"auto_init\":true,\"default_branch\":\"main\"}" >/dev/null
}

grant_access() {
  local pod=$1 permission=read
  case $(role_of "$pod") in coder|integrator) permission="write" ;; esac
  api PUT "/repos/$OWNER/code/collaborators/$pod" "{\"permission\":\"$permission\"}"
  [ "$(role_of "$pod")" = judge ] && api PUT "/repos/$OWNER/scenarios/collaborators/$pod" '{"permission":"read"}'
  return 0
}

protect_code() {
  reset_rules code
  local pod integrators=()
  for pod in "$@"; do
    case $(role_of "$pod") in
      coder) push_rule code "agents/$pod/**" "[\"$pod\"]" ;;
      integrator) integrators+=("\"$pod\"") ;;
    esac
  done
  local IFS=,
  [ ${#integrators[@]} -gt 0 ] && push_rule code integration "[${integrators[*]}]"
  close_everything_else code
}

protect_scenarios() {
  reset_rules scenarios
  push_rule scenarios main "[\"$OWNER\"]"
  close_everything_else scenarios
}

reset_rules() {
  local name id
  for name in $(api GET "/repos/$OWNER/$1/branch_protections" | jq -r '.[].rule_name | @uri'); do
    api DELETE "/repos/$OWNER/$1/branch_protections/$name" >/dev/null
  done
  for id in $(api GET "/repos/$OWNER/$1/tag_protections" | jq -r '.[].id'); do
    api DELETE "/repos/$OWNER/$1/tag_protections/$id" >/dev/null
  done
}

push_rule() {
  api POST "/repos/$OWNER/$1/branch_protections" \
    "{\"rule_name\":\"$2\",\"enable_push\":true,\"enable_push_whitelist\":true,\"push_whitelist_usernames\":$3}" >/dev/null
}

close_everything_else() {
  sleep "$RULE_ORDER_GAP_SECONDS"
  api POST "/repos/$OWNER/$1/branch_protections" '{"rule_name":"**","enable_push":false}' >/dev/null
  api POST "/repos/$OWNER/$1/tag_protections" "{\"name_pattern\":\"*\",\"whitelist_usernames\":[\"$OWNER\"]}" >/dev/null
}

main "$@"
