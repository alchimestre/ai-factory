#!/usr/bin/env bash
# Usage: bench/orchestrator.sh <results.jsonl> <reps> <coder-model> <orchestrator-model>...
# Sends bench/specs/toolbox/spec.md to the orchestrator once per rep for each orchestrator model, with one fixed coder.
# Each run gets fresh feature names, so no branch or scenario set is reused.
set -euo pipefail
results=$1 reps=$2 coder_model=$3
shift 3
spec_dir="$(dirname "$0")/specs/toolbox"
kubectl -n agents set env statefulset/coder "MODEL=$coder_model"
kubectl -n agents rollout status statefulset/coder --timeout=300s
kubectl -n agents wait --for=condition=Ready pod/coder-0 --timeout=300s
for model in "$@"; do
  kubectl -n agents set env statefulset/orchestrator "MODEL=$model"
  kubectl -n agents rollout status statefulset/orchestrator --timeout=300s
  kubectl -n agents wait --for=condition=Ready pod/orchestrator-0 --timeout=300s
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
    feature_count=$(find "$spec_dir/scenarios" -mindepth 1 -maxdepth 1 -type d | wc -l | tr -d ' ')
    jq -nc --arg label "$label" --arg coder "$coder_model" --argjson rep "$rep" --arg run "$run" --argjson features "$feature_count" \
      --argjson result "$run_result" --argjson events "$events" \
      '{label: $label, coder: $coder, rep: $rep, run: $run, features: $features,
        delivered: ([$events[] | select(.event == "delivered" and .delivered)] | length),
        rounds: ([$events[] | select(.event == "delivered") | .rounds] | add // 0),
        factoryErrors: ([$events[] | select(.event == "delivery failed")] | length),
        seconds: $result.seconds, usage: $result.usage, state: $result.state, report: $result.report}' | tee -a "$results"
  done
done
