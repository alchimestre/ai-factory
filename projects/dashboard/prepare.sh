#!/usr/bin/env bash
# Usage: projects/dashboard/prepare.sh <seed dir>
# Adds the ui-sdk docs, which ship inside its npm package, to docs/ui-sdk/: coders cannot browse the web.
set -euo pipefail
version=$(jq -r '.dependencies["@ui-sdk/react"]' "$1/package.json")
download=$(mktemp -d)
trap 'rm -rf "$download"' EXIT
npm pack --silent --pack-destination "$download" "@ui-sdk/react@$version" >/dev/null
tar -xzf "$download"/*.tgz -C "$download"
mkdir -p "$1/docs"
cp -R "$download/package/docs" "$1/docs/ui-sdk"
cp "$download/package/LICENSE" "$1/docs/ui-sdk/LICENSE"
