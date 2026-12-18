#!/usr/bin/env bash
# Usage: FACTORY=<namespace> bench/run.sh <results.jsonl> <reps> <model>...   e.g. bench/run.sh out.jsonl 2 anthropic/claude-sonnet-5-5:high
# Runs every case under bench/cases (or only those named in CASES, space-separated) once per rep for each coder model, one model at a time.
# The coder model set here overrides the factory config until the next deploy/up.sh.
set -euo pipefail
ns=${FACTORY:?set FACTORY to the factory namespace}
results=$1 reps=$2
shift 2
cases=${CASES:-$(cd "$(dirname "$0")/cases" && ls)}
for model in "$@"; do
  kubectl -n "$ns" set env statefulset/coder "MODEL=$model"
  kubectl -n "$ns" rollout status statefulset/coder --timeout=300s
  label=$(echo "$model" | tr '/:.' '---' | sed 's/^anthropic-//')
  # Each rep starts from a cleared cluster, so reps are independent.
  for rep in $(seq 1 "$reps"); do
    bash "$(dirname "$0")/reset-cluster.sh" "$ns"
    for pod in $(kubectl -n "$ns" get pods -l app=coder -o name | cut -d/ -f2); do "$(dirname "$0")/wait-reachable.sh" orchestrator-0 "$pod"; done
    # shellcheck disable=SC2086
    kubectl -n "$ns" exec orchestrator-0 -- node bench/coder.ts "$label" 1 $cases | tee -a "$results"
  done
done
