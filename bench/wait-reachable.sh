#!/usr/bin/env bash
# Usage: FACTORY=<namespace> bench/wait-reachable.sh <from-pod> <to-pod>   e.g. bench/wait-reachable.sh orchestrator-0 coder-0
# Waits until <to-pod> runs its StatefulSet's current revision, is Ready, and <from-pod> resolves it to its new IP.
# A terminating old pod still reports Ready, and DNS keeps the old IP for a few seconds after the new pod is Ready.
set -euo pipefail
ns=${FACTORY:?set FACTORY to the factory namespace}
from=$1 to=$2
statefulset=${to%-*}
attempts=150 pause_seconds=2
for _ in $(seq "$attempts"); do
  target=$(kubectl -n "$ns" get statefulset "$statefulset" -o jsonpath='{.status.updateRevision}')
  pod=$(kubectl -n "$ns" get pod "$to" -o json 2>/dev/null || echo '{}')
  pod_ip=$(jq -r --arg target "$target" 'select(.metadata.deletionTimestamp == null
    and .metadata.labels["controller-revision-hash"] == $target
    and any(.status.conditions[]?; .type == "Ready" and .status == "True")) | .status.podIP' <<<"$pod")
  if [ -n "$pod_ip" ]; then
    resolved=$(kubectl -n "$ns" exec "$from" -- getent hosts "$to.$statefulset.$ns.svc" | awk '{print $1}' || true)
    [ "$resolved" = "$pod_ip" ] && exit 0
  fi
  sleep "$pause_seconds"
done
echo "$to is not reachable from $from at its current revision" >&2
exit 1
