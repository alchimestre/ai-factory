#!/usr/bin/env bash
# Usage: bench/run.sh <results.jsonl> <reps> <model>...   e.g. bench/run.sh out.jsonl 2 anthropic/claude-sonnet-5-5:high
# Runs every case under bench/cases once per rep for each coder model, one model at a time.
set -euo pipefail
results=$1 reps=$2
shift 2
cases=$(cd "$(dirname "$0")/cases" && ls)
for model in "$@"; do
  kubectl -n agents set env statefulset/coder "MODEL=$model"
  kubectl -n agents rollout status statefulset/coder --timeout=300s
  # rollout status returns before the new pod listens; the bench fails on a refused connection without this.
  kubectl -n agents wait --for=condition=Ready pod/coder-0 --timeout=300s
  label=$(echo "$model" | tr '/:.' '---' | sed 's/^anthropic-//')
  # shellcheck disable=SC2086
  kubectl -n agents exec orchestrator-0 -- node bench/coder.ts "$label" "$reps" $cases | tee -a "$results"
done
