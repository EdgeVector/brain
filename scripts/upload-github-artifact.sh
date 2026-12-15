#!/usr/bin/env bash
# Upload workflow artifacts via @actions/artifact (supported on GitHub-hosted runners).
set -euo pipefail
exec npm exec --yes --package=@actions/artifact@2.2.1 -- \
  node "$(cd "$(dirname "$0")" && pwd)/upload-github-artifact.cjs" "$@"