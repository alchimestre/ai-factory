#!/usr/bin/env bash
# Usage: FACTORY=<namespace> bench/orchestrator.sh <spec> <results.jsonl> <reps>
# Sends bench/specs/<spec>/spec.md to the factory's orchestrator once per rep, with the models of its config.
# Each run gets fresh feature names, so no branch or scenario set is reused, and a new `code` repository, as a new factory has.
# To compare models, deploy one factory per model set.
set -euo pipefail
ns=${FACTORY:?set FACTORY to the factory namespace}
spec_dir="$(dirname "$0")/specs/$1"
results=$2 reps=$3
model_of() { kubectl -n "$ns" get statefulset "$1" -o jsonpath='{.spec.template.spec.containers[0].env[?(@.name=="MODEL")].value}'; }
coder_model=$(model_of coder)
model=$(model_of orchestrator)
planner_model=$(model_of planner)
label=$(echo "$ns-$model-planner-$planner_model" | tr '/:.' '---')
. "$(dirname "$0")/git-host.sh"
host=$(git_host_kind "$ns")
# The bare host has no protected branches: every ref goes and main restarts from an empty commit. The update hook stays installed.
reset_bare_code_repository() {
  local repo=$GIT_HOST_BARE_ROOT/code.git tree commit
  local pod=(kubectl -n "$ns" exec forgejo-0 -c forgejo -- git -C "$repo")
  local podin=(kubectl -n "$ns" exec -i forgejo-0 -c forgejo -- git -C "$repo")
  "${pod[@]}" for-each-ref --format='delete %(refname)' | "${podin[@]}" update-ref --stdin
  tree=$("${pod[@]}" hash-object -t tree -w /dev/null)
  commit=$("${pod[@]}" -c user.name=factory -c user.email=factory@factory.invalid commit-tree "$tree" -m 'chore: initial commit')
  "${pod[@]}" update-ref refs/heads/main "$commit"
}
# Forgejo refuses to delete the protected `integration` branch, so the whole repository goes and forgejo-setup.sh recreates it with its rules.
reset_code_repository() {
  if [ "$host" = bare ]; then reset_bare_code_repository; return; fi
  local forgejo=(kubectl -n "$ns" exec -i forgejo-0 -c forgejo --) password
  password=$(openssl rand -hex 16)
  "${forgejo[@]}" su-exec git forgejo admin user change-password --username factory --password "$password" --must-change-password=false >/dev/null
  "${forgejo[@]}" curl -sf -u "factory:$password" -X DELETE http://127.0.0.1:3000/api/v1/repos/factory/code >/dev/null
  "$(dirname "$0")/../deploy/forgejo-setup.sh" "$ns" >/dev/null
}
for rep in $(seq "$reps"); do
  reset_code_repository
  run=$(date +%s | tail -c 7)
  for set_dir in "$spec_dir"/scenarios/*/; do
    set_name=$(basename "$set_dir")
    [ "$set_name" = e2e ] && continue
    "$(dirname "$0")/push-scenarios.sh" "$set_name-$run" "$set_dir"*.json
  done
  # Journeys: e2e/<journey>/features.txt and *.json go to e2e/<journey>/, with the feature names suffixed as above.
  for journey_dir in "$spec_dir"/scenarios/e2e/*/; do
    [ -d "$journey_dir" ] || continue
    journey=$(basename "$journey_dir")
    [[ "$journey" =~ ^[a-z0-9][a-z0-9-]*$ ]] || continue
    [ -f "$journey_dir/features.txt" ] || continue
    suffixed=$(mktemp -d)
    bash "$(dirname "$0")/suffix-features.sh" "-$run" < "$journey_dir/features.txt" > "$suffixed/features.txt"
    "$(dirname "$0")/push-scenarios.sh" "e2e/$journey" "$suffixed/features.txt" "$journey_dir"*.json
    rm -rf "$suffixed"
  done
  since=$(date -u +%Y-%m-%dT%H:%M:%SZ)
  run_result=$(sed "s/{{RUN}}/$run/g" "$spec_dir/spec.md" | kubectl -n "$ns" exec -i operator-0 -- node bench/orchestrator.ts)
  events=$(kubectl -n "$ns" logs orchestrator-0 --since-time="$since" | grep -F -- "-$run" | jq -sc '[.[] | select(.event == "delivered" or .event == "delivery failed")]')
  feature_count=$(find -L "$spec_dir/scenarios" -mindepth 1 -maxdepth 1 -type d ! -name e2e | wc -l | tr -d ' ')
  jq -nc --arg label "$label" --arg coder "$coder_model" --arg planner "$planner_model" --argjson rep "$rep" --arg run "$run" --argjson features "$feature_count" \
    --argjson result "$run_result" --argjson events "$events" \
    '{label: $label, coder: $coder, planner: $planner, rep: $rep, run: $run, features: $features,
      delivered: ([$events[] | select(.event == "delivered")] | group_by(.feature) | map(select(last.delivered)) | length),
      rounds: ([$events[] | select(.event == "delivered") | .rounds] | add // 0),
      factoryErrors: ([$events[] | select(.event == "delivery failed")] | length),
      seconds: $result.seconds, usage: $result.usage, plannerUsage: $result.plannerUsage, state: $result.state, report: $result.report}' | tee -a "$results"
done
