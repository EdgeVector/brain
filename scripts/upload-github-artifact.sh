#!/usr/bin/env bash
# Upload workflow artifacts via @actions/artifact (supported on GitHub-hosted runners).
set -euo pipefail
root="$(cd "$(dirname "$0")" && pwd)"
cache="${RUNNER_TEMP:-/tmp}/brain-actions-artifact-npm"
mkdir -p "$cache"
if [[ ! -d "$cache/node_modules/@actions/artifact" ]]; then
  npm install --prefix "$cache" @actions/artifact@2.2.1 --silent
fi
NODE_PATH="$cache/node_modules" exec node "$root/upload-github-artifact.cjs" "$@"