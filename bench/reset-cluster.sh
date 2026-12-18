#!/usr/bin/env bash
# Usage: bench/reset-cluster.sh <namespace>
# Clears every agent's /data, restarts the agent pods and waits until they are ready, then clears the sandbox pods.
# Agents are selected only by the factory.agent=true label; the git host and npm cache are never touched. Mirrors deploy/reset.ts.
set -euo pipefail
if [ $# -lt 1 ] || [ -z "$1" ]; then
  echo "usage: $0 <namespace>" >&2
  exit 2
fi
ns=$1
READY_TIMEOUT=300s
SELECTOR=factory.agent=true

for pod in $(kubectl -n "$ns" get pods -l "$SELECTOR" -o name); do
  kubectl -n "$ns" exec "$pod" -- sh -c '[ -d /data ] || exit 0; rm -rf /data/* /data/.[!.]* /data/..?*'
done
kubectl -n "$ns" delete pods -l "$SELECTOR" --wait=true
for sts in $(kubectl -n "$ns" get statefulsets -l "$SELECTOR" -o name); do
  kubectl -n "$ns" rollout status "$sts" --timeout="$READY_TIMEOUT"
done
kubectl -n "$ns" wait --for=condition=Ready pod -l "$SELECTOR" --timeout="$READY_TIMEOUT"
kubectl -n "$ns-sandboxes" delete pods --all --wait=true || true
