#!/usr/bin/env bash
# Usage: deploy/up.sh <factory.yaml> [env-file]   e.g. deploy/up.sh factories/example.yaml .env
# Applies the factory's manifests and its factory-keys Secret, waits for its pods, then creates the git host's repositories and hooks.
# Apply deploy/cluster.yaml once per cluster first.
set -euo pipefail
config=$1 env_file=${2:-.env}
here=$(dirname "$0")
ns=$(node -e 'console.log(require("yaml").parse(require("fs").readFileSync(process.argv[1], "utf8")).name)' "$config")
node "$here/factory.ts" "$config" | kubectl apply -f -
kubectl -n "$ns" create secret generic factory-keys --from-env-file="$env_file" --dry-run=client -o yaml | kubectl apply -f -
for statefulset in $(kubectl -n "$ns" get statefulsets -o name); do kubectl -n "$ns" rollout status "$statefulset" --timeout=600s; done
bash "$here/git-setup.sh" "$ns"
