#!/usr/bin/env bash
# Run the install steps of lastdb-app.json (prepare or probe) in a source directory, exactly as written,
# with the environment the registry installer gives them (lastdb_node managed_steps.rs: env_clear, then
# HOME PATH TMPDIR USER LOGNAME SSH_AUTH_SOCK LASTDB_APPS_ROOT LANG, then the app variables below).
# Usage, inside `lastdb dev exec --as-app brain owner --`:
#   bash scripts/run-manifest-steps.sh <prepare|probe> <source dir>
set -euo pipefail
phase="${1:?phase (prepare or probe)}"
source_dir="${2:?source dir}"
manifest="$source_dir/lastdb-app.json"
list="$(mktemp "${TMPDIR:-/tmp}/manifest-steps.XXXXXX")"
trap 'rm -f "$list"' EXIT
jq -c --arg phase "$phase" '.install[$phase][]' "$manifest" > "$list"
[ -s "$list" ] || { echo "run-manifest-steps: no $phase steps in $manifest" >&2; exit 1; }

pass=()
for name in HOME PATH TMPDIR USER LOGNAME SSH_AUTH_SOCK LASTDB_APPS_ROOT LANG; do
  if [ -n "${!name:-}" ]; then pass+=("$name=${!name}"); fi
done
pass+=("LASTDB_HOME=$LASTDB_HOME" "LASTDB_DATA_DIR=$LASTDB_HOME" "LASTDB_SOCKET_PATH=$LASTDB_SOCKET_PATH"
  "LASTDB_APP_DATA=$LASTDB_APP_DATA" "LASTDB_APP_ID=brain" "LASTDB_APP_SOURCE_DIR=$source_dir"
  "LAST_STACK_SETUP_PRESERVE_SERVICES=1")

while IFS= read -r step; do
  argv=()
  while IFS= read -r word; do argv+=("$word"); done < <(jq -r '.argv[]' <<< "$step")
  # A previous release's manifest expresses the timeout in seconds.
  limit="$(jq -r 'if .timeout_ms != null then (.timeout_ms / 1000 | ceil) else .timeout_s end' <<< "$step")"
  echo "run-manifest-steps: $phase: ${argv[*]} ($limit seconds)"
  started="$SECONDS"
  (cd "$source_dir" && env -i "${pass[@]}" "${argv[@]}" < /dev/null)
  took=$((SECONDS - started))
  echo "run-manifest-steps: $phase step took ${took}s of ${limit}s"
  [ "$took" -lt "$limit" ] || { echo "run-manifest-steps: the step ran past its time limit" >&2; exit 1; }
done < "$list"
