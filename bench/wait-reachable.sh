#!/usr/bin/env bash
# Usage: bench/wait-reachable.sh <from-pod> <to-pod>   e.g. bench/wait-reachable.sh orchestrator-0 coder-0
# Waits until <from-pod> resolves <to-pod> to its current IP. Ready comes before DNS drops a restarted pod's old IP,
# and a bench started in that window times out connecting to the dead address.
set -euo pipefail
from=$1 to=$2
attempts=60 pause_seconds=2
kubectl -n agents wait --for=condition=Ready "pod/$to" --timeout=300s >/dev/null
pod_ip=$(kubectl -n agents get pod "$to" -o jsonpath='{.status.podIP}')
for _ in $(seq "$attempts"); do
  resolved=$(kubectl -n agents exec "$from" -- getent hosts "$to.${to%-*}.agents.svc" | awk '{print $1}' || true)
  [ "$resolved" = "$pod_ip" ] && exit 0
  sleep "$pause_seconds"
done
echo "$from still resolves $to to ${resolved:-nothing}, not $pod_ip" >&2
exit 1
