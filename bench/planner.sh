#!/usr/bin/env bash
# Usage: FACTORY=<namespace> bench/planner.sh <results.jsonl> <reps> <spec>...
# Sends each bench/specs/<spec>/spec.md to the factory's planner once per rep and appends one JSON line per plan.
# The planner model is the one deployed; to compare models, change roles.planner and rerun deploy/up.sh between runs.
set -euo pipefail
ns=${FACTORY:?set FACTORY to the factory namespace}
results=$1 reps=$2
shift 2
model=$(kubectl -n "$ns" get statefulset planner -o jsonpath='{.spec.template.spec.containers[0].env[?(@.name=="MODEL")].value}')
for rep in $(seq "$reps"); do
  for spec in "$@"; do
    spec_dir="$(dirname "$0")/specs/$spec"
    run=$(date +%s | tail -c 7)
    features=$(find -L "$spec_dir/scenarios" -mindepth 1 -maxdepth 1 -type d -exec basename {} \; | sed "s/\$/-$run/")
    # shellcheck disable=SC2086
    sed "s/{{RUN}}/$run/g" "$spec_dir/spec.md" | kubectl -n "$ns" exec -i operator-0 -- node bench/planner.ts $features |
      jq -c --arg model "$model" --arg spec "$spec" --argjson rep "$rep" '{model: $model, spec: $spec, rep: $rep} + .' | tee -a "$results"
  done
done
