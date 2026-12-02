#!/usr/bin/env bash
# One-off product exercise on a disposable developer org in GitHub Actions.
set -euo pipefail
[[ "${GITHUB_ACTIONS:-}" == true && -d "${RUNNER_TEMP:-}" ]] || exit 2

repo="$(cd "$(dirname "$0")/.." && pwd)"
work="$(mktemp -d "$RUNNER_TEMP/brain-org.XXXXXX")"
unset LASTDB_HOME LASTDB_SOCKET_PATH LASTDB_APPS_ROOT LASTDB_APP LASTDB_APP_DATA
unset LASTDB_DEV_DATABASE_ID LASTDB_DATABASE_ID LASTDB_RELAY_URL FOLDDB_SOCKET_PATH
cd "$work"

cleanup() {
  local status=$?
  if ! lastdb dev down --delete; then status=1; fi
  rm -rf "$work"
  exit "$status"
}
trap cleanup EXIT

lastdb dev up --preset org --json > "$work/status.json"
database="$(jq -er 'select(.relay.kind == "local") | .database | select(test("^[0-9a-f]{64}$"))' "$work/status.json")"
jq -e 'all(.nodes[]; .database != .default_database)' "$work/status.json" > /dev/null
lastdb dev install owner "$repo"
lastdb dev install reader "$repo"

# Install the manifest's schema set on the shared database. dev install registers
# the local app grant and places the same schemas in the personal database.
lastdb dev exec owner -- bash -s -- "$repo/lastdb-app.json" <<'PLACE'
set -euo pipefail
jq -c --arg db "$LASTDB_DEV_DATABASE_ID" '
  .schemas[] | .name = ("brain/" + .name)
  | {action:"declare_schema", database:$db, app_id:"brain", schema:.}
' "$1" | while IFS= read -r body; do
  if ! reply="$(curl --silent --show-error --fail-with-body --unix-socket "$LASTDB_SOCKET_PATH" \
    -H 'Content-Type: application/json' --data-binary "$body" http://localhost/v1/x/databases)"; then
    printf '%s\n' "$reply" >&2
    exit 1
  fi
done
PLACE

for role in owner reader; do
  lastdb dev exec --as-app brain "$role" -- env \
    BRAIN_CONFIG="$work/$role.json" LASTSEEK_BIN="$work/no-lastseek" bun "$repo/src/cli.ts" init
done

brain_at() {
  local role="$1" target="$2"
  shift 2
  if [[ "$target" == org ]]; then
    lastdb dev exec --as-app brain "$role" -- env "LASTDB_DATABASE_ID=$database" \
      BRAIN_CONFIG="$work/$role.json" LASTSEEK_BIN="$work/no-lastseek" bun "$repo/src/cli.ts" "$@"
  else
    lastdb dev exec --as-app brain "$role" -- env -u LASTDB_DATABASE_ID \
      BRAIN_CONFIG="$work/$role.json" LASTSEEK_BIN="$work/no-lastseek" bun "$repo/src/cli.ts" "$@"
  fi
}

put() {
  printf -- '---\ntype: concept\ntitle: Org scope exercise\n---\n%s\n' "$2" \
    | brain_at owner "$1" put workspace-note
}
put personal 'Private copy for the spike'
put org 'Shared copy for the spike'
brain_at owner personal get workspace-note --type concept --json > "$work/personal.json"
jq -e '.body == "Private copy for the spike"' "$work/personal.json" > /dev/null
brain_at owner org get workspace-note --type concept --json > "$work/owner-org.json"
jq -e '.body == "Shared copy for the spike"' "$work/owner-org.json" > /dev/null
echo "Brain resolved the same slug to different personal and org records."

printf '%s\n' 'Synthetic Brain org attachment' > "$work/example.txt"
brain_at owner org attach workspace-note "$work/example.txt" --type concept

deadline=$((SECONDS + 100))
until brain_at reader org get workspace-note --type concept --json > "$work/read.json" 2> "$work/read.err" \
    && jq -e '.body == "Shared copy for the spike"' "$work/read.json" > /dev/null \
    && brain_at reader org attachment get workspace-note example.txt --type concept -o "$work/received.txt" --force \
        > "$work/attachment.out" 2> "$work/attachment.err"; do
  if (( SECONDS >= deadline )); then
    cat "$work/read.err" >&2
    if [[ -f "$work/attachment.err" ]]; then cat "$work/attachment.err" >&2; fi
    exit 1
  fi
  sleep 2
done
cmp "$work/example.txt" "$work/received.txt"

if brain_at reader personal get workspace-note --type concept --json > "$work/unexpected.json" 2> "$work/unexpected.err"; then
  echo "The shared record was visible in the reader's personal database." >&2
  exit 1
fi
if lastdb dev exec --as-app brain owner -- env LASTDB_DATABASE_ID=invalid \
    BRAIN_CONFIG="$work/owner.json" bun "$repo/src/cli.ts" get workspace-note --type concept \
    > "$work/invalid.out" 2> "$work/invalid.err"; then
  echo "Brain accepted a malformed database selector." >&2
  exit 1
fi
grep -q 'LASTDB_DATABASE_ID must be' "$work/invalid.err"

summary="Brain org spike passed. A reader on a separate node read the shared note and recovered identical attachment bytes. Personal and org copies of the same slug stayed separate, and an invalid selector was refused."
printf '%s\n' "$summary"
if [[ -n "${GITHUB_STEP_SUMMARY:-}" ]]; then printf '%s\n' "$summary" >> "$GITHUB_STEP_SUMMARY"; fi
