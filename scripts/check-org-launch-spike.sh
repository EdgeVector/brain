#!/usr/bin/env bash
# One-off CI exercise. The app clients receive only their usual launcher environment.
set -Eeuo pipefail
trap 'echo "Org launcher check failed at line $LINENO" >&2' ERR
[[ "${GITHUB_ACTIONS:-}" == true && -d "${RUNNER_TEMP:-}" ]] || exit 2

repo="$(cd "$(dirname "$0")/.." && pwd)"
work="$(mktemp -d "$RUNNER_TEMP/org-launch.XXXXXX")"
unset LASTDB_HOME LASTDB_SOCKET_PATH LASTDB_APPS_ROOT LASTDB_APP LASTDB_APP_DATA
unset LASTDB_DEV_DATABASE_ID LASTDB_DATABASE_ID LASTDB_RELAY_URL FOLDDB_SOCKET_PATH
cd "$work"

publisher_gateway=""
reader_gateway=""
cleanup() {
  local status=$?
  for pid in "$publisher_gateway" "$reader_gateway"; do
    if [[ -n "$pid" ]]; then
      kill "$pid" 2>/dev/null || true
      wait "$pid" 2>/dev/null || true
    fi
  done
  if ! lastdb dev down --delete; then status=1; fi
  rm -rf "$work"
  exit "$status"
}
trap cleanup EXIT

lastdb dev up --preset org --json > "$work/status.json"
database="$(jq -er 'select(.relay.kind == "local") | .database | select(test("^[0-9a-f]{64}$"))' "$work/status.json")"
personal="$(jq -er '.nodes[] | select(.name == "owner") | .default_database' "$work/status.json")"
[[ "$database" != "$personal" ]]

mkdir "$work/client"
cat > "$work/client/lastdb-app.json" <<'MANIFEST'
{
  "app_id": "orgfixture",
  "version": "0.1.0",
  "dependencies": [],
  "schemas": [{
    "name": "Note",
    "owner_app_id": "orgfixture",
    "descriptive_name": "Org launch note",
    "purpose_statement": "Synthetic note for the independent app client.",
    "schema_type": "Hash",
    "record_keys": {"primary": {"kind": "hash"}, "alternates": {}},
    "fields": ["text"],
    "field_types": {"text": "String"},
    "field_descriptions": {"text": "Note text."},
    "field_data_classifications": {"text": {"sensitivity_level": 0, "data_domain": "general"}},
    "field_versions": {"text": 1}
  }],
  "access": {"read": ["orgfixture/Note"], "write": ["orgfixture/Note"], "extensions": []}
}
MANIFEST

place_schemas() {
  lastdb dev exec owner -- bash -s -- "$1/lastdb-app.json" <<'PLACE'
set -euo pipefail
jq -c --arg db "$LASTDB_DEV_DATABASE_ID" '
  .app_id as $app | .schemas[] | .name = ($app + "/" + .name)
  | {action:"declare_schema", database:$db, app_id:$app, schema:.}
' "$1" | while IFS= read -r body; do
  if ! reply="$(curl --silent --show-error --fail-with-body --unix-socket "$LASTDB_SOCKET_PATH" \
    -H 'Content-Type: application/json' --data-binary "$body" http://localhost/v1/x/databases)"; then
    printf '%s\n' "$reply" >&2
    exit 1
  fi
done
PLACE
}

for source in "$repo" "$work/client"; do
  lastdb dev install owner "$source"
  lastdb dev install reader "$source"
  place_schemas "$source"
done

start_gateway() {
  local role="$1" upstream
  upstream="$(jq -er --arg role "$role" '.nodes[] | select(.name == $role) | .app_socket' "$work/status.json")"
  python3 "$repo/scripts/org-socket-spike.py" "$work/$role.sock" "$upstream" "$database" &
}
start_gateway owner
publisher_gateway=$!
start_gateway reader
reader_gateway=$!
for role in owner reader; do
  deadline=$((SECONDS + 8))
  while [[ ! -S "$work/$role.sock" ]]; do
    (( SECONDS < deadline )) || { echo "Missing $role org socket" >&2; exit 1; }
    sleep 1
  done
done

launch() {
  local role="$1" scope="$2" app="$3"
  shift 3
  if [[ "$scope" == org ]]; then
    lastdb dev exec --as-app "$app" "$role" -- env LASTDB_SOCKET_PATH="$work/$role.sock" "$@"
  else
    lastdb dev exec --as-app "$app" "$role" -- "$@"
  fi
}

brain_at() {
  local role="$1" scope="$2"
  shift 2
  launch "$role" "$scope" brain env BRAIN_CONFIG="$work/$role-$scope.json" \
    LASTSEEK_BIN="$work/no-lastseek" bun "$repo/src/cli.ts" "$@"
}

raw_at() {
  local role="$1" scope="$2" path="$3"
  launch "$role" "$scope" orgfixture bash -c '
    curl --silent --show-error --unix-socket "$LASTDB_SOCKET_PATH" \
      -H "X-LastDB-App: $LASTDB_APP" -H "Content-Type: application/json" \
      --data-binary @- "http://localhost$1"
  ' _ "$path"
}

put() {
  printf -- '---\ntype: concept\ntitle: Workspace setup\n---\n%s\n' "$2" \
    | brain_at owner "$1" put workspace-note
}
brain_at owner personal init
brain_at owner org init
brain_at reader org init
put personal 'Personal note'
put org 'Org note'
brain_at owner personal get workspace-note --type concept --json | jq -e '.body == "Personal note"'
brain_at owner org get workspace-note --type concept --json | jq -e '.body == "Org note"'
printf '%s\n' 'Synthetic Brain org attachment' > "$work/example.txt"
brain_at owner org attach workspace-note "$work/example.txt" --type concept

printf '%s\n' '{"mutations":[{"schema":"orgfixture/Note","op":"create","key":{"hash":"shared"},"record":{"text":"Raw HTTP client"}}]}' \
  | raw_at owner org /v1/write | jq -e '.status == "applied" and .written == 1'
note='{"reads":[{"schema":"orgfixture/Note","key":{"hash":"shared"}}]}'
deadline=$((SECONDS + 100))
until brain_at reader org get workspace-note --type concept --json > "$work/read.json" 2> "$work/read.err" \
    && jq -e '.body == "Org note"' "$work/read.json" > /dev/null \
    && brain_at reader org attachment get workspace-note example.txt --type concept -o "$work/received.txt" --force \
        > "$work/attachment.out" 2> "$work/attachment.err" \
    && printf '%s\n' "$note" | raw_at reader org /v1/read > "$work/client-read.json" \
    && jq -e '.results[0].records[0].record.text == "Raw HTTP client"' "$work/client-read.json" > /dev/null; do
  if (( SECONDS >= deadline )); then
    for path in "$work/read.err" "$work/attachment.err" "$work/client-read.json"; do
      if [[ -f "$path" ]]; then cat "$path" >&2; fi
    done
    exit 1
  fi
  sleep 2
done
cmp "$work/example.txt" "$work/received.txt"

printf '%s\n' "$note" | raw_at owner personal /v1/read | jq -e '.results[0].records == []'
jq -c --arg db "$personal" '.reads[0].database = $db' <<< "$note" \
  | raw_at owner org /v1/read | jq -e '.error.code == "invalid_request"'
jq -c '.reads[0].schema = "brain/Concept"' <<< "$note" \
  | raw_at owner org /v1/read | jq -e '(.results[0].error // .error).code == "permission_denied"'

summary="Org launch spike passed. Stock Brain kept personal and org notes separate and a second node recovered identical attachment bytes. An independent HTTP app wrote and read through the same launcher. Conflicting database selectors were rejected and the normal schema grant was enforced."
printf '%s\n' "$summary"
if [[ -n "${GITHUB_STEP_SUMMARY:-}" ]]; then printf '%s\n' "$summary" >> "$GITHUB_STEP_SUMMARY"; fi
