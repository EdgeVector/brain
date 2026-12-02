#!/usr/bin/env bash
# A transient registry response can fail Bun's tarball integrity check. Retry a
# frozen install once; lockfile and integrity validation still apply both times.
set -euo pipefail

if bun install --frozen-lockfile; then
  exit 0
fi

echo "bun install failed; retrying once" >&2
bun install --frozen-lockfile
