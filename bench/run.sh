#!/usr/bin/env bash
# Usage: bench/run.sh <results.jsonl> <reps> <model>...   e.g. bench/run.sh out.jsonl 2 anthropic/claude-sonnet-5-5:high
# Runs every case under bench/cases (or only those named in CASES, space-separated) once per rep for each coder model, one model at a time.
set -euo pipefail
results=$1 reps=$2
shift 2
cases=${CASES:-$(cd "$(dirname "$0")/cases" && ls)}
for model in "$@"; do
  kubectl -n agents set env statefulset/coder "MODEL=$model"
  kubectl -n agents rollout status statefulset/coder --timeout=300s
  for pod in $(kubectl -n agents get pods -l app=coder -o name | cut -d/ -f2); do "$(dirname "$0")/wait-reachable.sh" orchestrator-0 "$pod"; done
  label=$(echo "$model" | tr '/:.' '---' | sed 's/^anthropic-//')
  # shellcheck disable=SC2086
  kubectl -n agents exec orchestrator-0 -- node bench/coder.ts "$label" "$reps" $cases | tee -a "$results"
done
