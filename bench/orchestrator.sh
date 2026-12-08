#!/usr/bin/env bash
# Usage: bench/orchestrator.sh <spec> <results.jsonl> <reps> <coder-model> <orchestrator-model>...
# Sends bench/specs/<spec>/spec.md to the orchestrator once per rep for each orchestrator model, with one fixed coder.
# Each run gets fresh feature names, so no branch or scenario set is reused.
set -euo pipefail
spec_dir="$(dirname "$0")/specs/$1"
results=$2 reps=$3 coder_model=$4
shift 4
kubectl -n agents set env statefulset/coder "MODEL=$coder_model"
kubectl -n agents rollout status statefulset/coder --timeout=300s
for pod in $(kubectl -n agents get pods -l app=coder -o name | cut -d/ -f2); do "$(dirname "$0")/wait-reachable.sh" orchestrator-0 "$pod"; done
for model in "$@"; do
  kubectl -n agents set env statefulset/orchestrator "MODEL=$model"
  kubectl -n agents rollout status statefulset/orchestrator --timeout=300s
  "$(dirname "$0")/wait-reachable.sh" operator-0 orchestrator-0
  label=$(echo "$model" | tr '/:.' '---' | sed 's/^anthropic-//')
  for rep in $(seq "$reps"); do
    run=$(date +%s | tail -c 7)
    for set_dir in "$spec_dir"/scenarios/*/; do
      set_name=$(basename "$set_dir")
      "$(dirname "$0")/push-scenarios.sh" "$set_name-$run" "$set_dir"*.json
    done
    since=$(date -u +%Y-%m-%dT%H:%M:%SZ)
    run_result=$(sed "s/{{RUN}}/$run/g" "$spec_dir/spec.md" | kubectl -n agents exec -i operator-0 -- node bench/orchestrator.ts)
    events=$(kubectl -n agents logs orchestrator-0 --since-time="$since" | grep -F -- "-$run" | jq -sc '[.[] | select(.event == "delivered" or .event == "delivery failed")]')
    feature_count=$(find -L "$spec_dir/scenarios" -mindepth 1 -maxdepth 1 -type d | wc -l | tr -d ' ')
    jq -nc --arg label "$label" --arg coder "$coder_model" --argjson rep "$rep" --arg run "$run" --argjson features "$feature_count" \
      --argjson result "$run_result" --argjson events "$events" \
      '{label: $label, coder: $coder, rep: $rep, run: $run, features: $features,
        delivered: ([$events[] | select(.event == "delivered")] | group_by(.feature) | map(select(last.delivered)) | length),
        rounds: ([$events[] | select(.event == "delivered") | .rounds] | add // 0),
        factoryErrors: ([$events[] | select(.event == "delivery failed")] | length),
        seconds: $result.seconds, usage: $result.usage, state: $result.state, report: $result.report}' | tee -a "$results"
  done
done
