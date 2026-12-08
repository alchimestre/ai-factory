#!/usr/bin/env bash
# Usage: FACTORY=<namespace> deploy/dashboard.sh <image tag>
# Builds the dashboard image from the code repo's integration branch, where the factory built it.
# Load the image into the cluster, set `dashboard.image` in the factory config, then apply deploy/factory.ts.
set -euo pipefail
ns=${FACTORY:?set FACTORY to the factory namespace}
source=$(mktemp -d)
trap 'rm -rf "$source"' EXIT
kubectl -n "$ns" exec forgejo-0 -c forgejo -- su-exec git git -C /data/git/repositories/factory/code.git archive --format=tar integration | tar -x -C "$source"
docker build --platform linux/amd64 -f "$(dirname "$0")/dashboard.Dockerfile" -t "$1" "$source"
