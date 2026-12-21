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

# Empty the shared build cache so no rep reuses results of an earlier rep. The claim itself is kept.
sandbox_ns="$ns-sandboxes"
CACHE_CLAIM=build-cache
CACHE_RESET_JOB=build-cache-reset
BUILD_CACHE_RESET_TIMEOUT_SECONDS=${BUILD_CACHE_RESET_TIMEOUT_SECONDS:-300}
POLL_INTERVAL_SECONDS=${POLL_INTERVAL_SECONDS:-2}

if ! kubectl -n "$sandbox_ns" get pvc "$CACHE_CLAIM" >/dev/null 2>&1; then
  echo "skip: no claim $CACHE_CLAIM in $sandbox_ns, build cache not reset"
  exit 0
fi

runtime_class=$(kubectl get namespace "$sandbox_ns" -o jsonpath='{.metadata.labels.factory\.example/runtime-class}')
runtime_class_line=
if [ -n "$runtime_class" ]; then
  runtime_class_line="\"runtimeClassName\": \"$runtime_class\","
fi

kubectl -n "$sandbox_ns" delete job "$CACHE_RESET_JOB" --ignore-not-found --wait
cat <<EOF | kubectl -n "$sandbox_ns" apply -f -
{
  "apiVersion": "batch/v1",
  "kind": "Job",
  "metadata": {"name": "$CACHE_RESET_JOB"},
  "spec": {
    "backoffLimit": 0,
    "template": {
      "metadata": {"labels": {"phase": "build"}},
      "spec": {
        $runtime_class_line
        "restartPolicy": "Never",
        "automountServiceAccountToken": false,
        "enableServiceLinks": false,
        "volumes": [{"name": "cache", "persistentVolumeClaim": {"claimName": "$CACHE_CLAIM"}}],
        "containers": [{
          "name": "reset",
          "image": "alpine:3.25",
          "command": ["sh", "-c", "find /build-cache -mindepth 1 -delete"],
          "volumeMounts": [{"name": "cache", "mountPath": "/build-cache"}]
        }]
      }
    }
  }
}
EOF

outcome=timeout
waited=0
while [ "$waited" -lt "$BUILD_CACHE_RESET_TIMEOUT_SECONDS" ]; do
  status=$(kubectl -n "$sandbox_ns" get job "$CACHE_RESET_JOB" -o jsonpath='{.status.succeeded} {.status.failed}' || true)
  succeeded=${status%% *}
  failed=${status#* }
  if [ -n "$succeeded" ] && [ "$succeeded" != 0 ]; then
    outcome=done
    break
  fi
  if [ -n "$failed" ] && [ "$failed" != 0 ]; then
    outcome=failed
    break
  fi
  sleep "$POLL_INTERVAL_SECONDS"
  waited=$((waited + POLL_INTERVAL_SECONDS))
done

kubectl -n "$sandbox_ns" delete job "$CACHE_RESET_JOB" --ignore-not-found --wait --cascade=foreground || true

if [ "$outcome" != done ]; then
  echo "build cache reset job $CACHE_RESET_JOB: $outcome" >&2
  exit 1
fi
