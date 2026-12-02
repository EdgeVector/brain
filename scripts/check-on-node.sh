#!/usr/bin/env bash
# The app's own check on a real node: writes and reads through brain's own commands, outputs compared.
# Run it as the installed app: lastdb dev exec --as-app brain owner -- bash scripts/check-on-node.sh
# The SDK finds the app socket from LASTDB_SOCKET_PATH, which `lastdb dev exec --as-app` sets.
#
# Covers: put, get, append, status change, keyword search, list --type with a small -n paged through
# records that share ONE update time (PR 528), --updated-since reads (PR 527), a status read, a delete.
# Semantic search needs LastSeek and its model; this check does not cover it (LASTSEEK_BIN is absent).
set -euo pipefail
cd "$(dirname "$0")/.."

work="$(mktemp -d "${TMPDIR:-/tmp}/brain-check.XXXXXX")"
trap 'rm -rf "$work"' EXIT
# A config file of its own, so the check never touches a config on the machine.
export BRAIN_CONFIG="$work/config.json"
export LASTSEEK_BIN="$work/absent-lastseek"
fail() { echo "check-on-node: $*" >&2; exit 1; }

# One brain command at a frozen clock (scripts/check-clock.ts): `at <ISO time> <brain args...>`.
at() {
  local when="$1"
  shift
  BRAIN_CHECK_NOW="$when" bun --preload ./scripts/check-clock.ts src/cli.ts "$@"
}
brain() { bun src/cli.ts "$@"; }
# Compare one value with the expected text.
expect() { [ "$2" = "$3" ] || fail "$1: expected '$3', got '$2'"; }

OLD="2026-11-01T10:00:00.000Z"      # the shared update time of eq-1 .. eq-7
MAIN_CREATED="2026-11-15T10:00:00.000Z"
MAIN_APPENDED="2026-11-20T10:00:00.000Z"
MAIN_PARKED="2026-11-25T10:00:00.000Z"

brain init > "$work/init.out"

# --- put: seven records with the same update time, then one record that changes over time.
for n in 1 2 3 4 5 6 7; do
  printf -- '---\ntype: concept\nslug: eq-%s\ntitle: Equal %s\n---\nbody of equal record %s\n' "$n" "$n" "$n" \
    | at "$OLD" put > /dev/null
done
printf -- '---\ntype: concept\nslug: ci-main\ntitle: CI main\ntags: [alpha, beta]\n---\nfirst line with keyword zebra\n' \
  | at "$MAIN_CREATED" put > "$work/put.out"
grep -q '^created concept ci-main revision=' "$work/put.out" || fail "put did not report a created record: $(cat "$work/put.out")"

# --- get: the body, title, tags and times that put wrote.
brain get ci-main --json > "$work/get1.json"
expect "get type" "$(jq -r .type "$work/get1.json")" "concept"
expect "get title" "$(jq -r .title "$work/get1.json")" "CI main"
expect "get body" "$(jq -r .body "$work/get1.json")" "first line with keyword zebra"
expect "get tags" "$(jq -c .tags "$work/get1.json")" '["alpha","beta"]'
expect "get status" "$(jq -r .status "$work/get1.json")" "active"
expect "get updated_at" "$(jq -r .updated_at "$work/get1.json")" "$MAIN_CREATED"

# --- append: the chunk joins the body; the update time moves.
printf 'appended line\n' | at "$MAIN_APPENDED" append ci-main --type concept --json > "$work/append.json"
expect "append ok" "$(jq -r .ok "$work/append.json")" "true"
brain get ci-main --json > "$work/get2.json"
expect "append body" "$(jq -r .body "$work/get2.json")" "$(printf 'first line with keyword zebra\n\nappended line\n')"
expect "append updated_at" "$(jq -r .updated_at "$work/get2.json")" "$MAIN_APPENDED"

# --- status change.
expect "status before" "$(brain status ci-main --json | jq -r .status)" "active"
at "$MAIN_PARKED" status ci-main parked > /dev/null
expect "status after" "$(brain status ci-main --json | jq -r .status)" "parked"
brain get ci-main --json > "$work/get3.json"
expect "status updated_at" "$(jq -r .updated_at "$work/get3.json")" "$MAIN_PARKED"
expect "status keeps the appended body" "$(jq -r .body "$work/get3.json")" "$(printf 'first line with keyword zebra\n\nappended line\n')"

# --- keyword search through brain's own path (no LastSeek).
brain search zebra --json > "$work/search.json"
expect "search hits" "$(jq -c '[.[].slug]' "$work/search.json")" '["ci-main"]'
brain ask zebra --json > "$work/ask.json"
expect "ask hits" "$(jq -c '[.[].slug]' "$work/ask.json")" '["ci-main"]'

# --- find ranks by LastSeek only; without it the command says so and exits non-zero.
if brain find --match zebra > "$work/find.out" 2>&1; then fail "find answered without LastSeek"; fi
grep -q "brain find needs LastSeek" "$work/find.out" || fail "find did not say it needs LastSeek: $(cat "$work/find.out")"

# --- list --type with -n 3: three pages over eight records. Newest first, equal times by slug.
page_walk() {
  # page_walk <label> <size> <expected slugs, comma separated> [list options...]
  local label="$1" size="$2" want="$3" got="" cursor="" count=0 out
  shift 3
  while :; do
    if [ -n "$cursor" ]; then
      out="$(brain list "$@" -n "$size" --json --page "$cursor")"
    else
      out="$(brain list "$@" -n "$size" --json)"
    fi
    count=$((count + 1))
    got="$got$(jq -r '[.items[].slug] | join(",")' <<< "$out" | sed 's/^\(.\)/,\1/')"
    cursor="$(jq -r '.next_page // empty' <<< "$out")"
    if [ -z "$cursor" ]; then
      expect "$label: the last page is not truncated" "$(jq -r .truncated <<< "$out")" "false"
      break
    fi
    case "$cursor" in mk2.*) ;; *) fail "$label: the page cursor is not an mk2. cursor: $cursor" ;; esac
    [ "$count" -lt 20 ] || fail "$label: the list did not stop after 20 pages"
  done
  expect "$label: the slugs in order" "${got#,}" "$want"
  echo "$count" > "$work/pages"
}

ALL="ci-main,eq-1,eq-2,eq-3,eq-4,eq-5,eq-6,eq-7"
page_walk "list -n 3" 3 "$ALL" --type concept
expect "list -n 3 page count" "$(cat "$work/pages")" "3"
page_walk "list -n 1" 1 "$ALL" --type concept
expect "list -n 1 page count" "$(cat "$work/pages")" "8"

# --- --updated-since: a read of the marked field with a typed start bound.
brain list --type concept --updated-since 2026-11-10 --json > "$work/since.json"
expect "updated-since slugs" "$(jq -c '[.items[].slug]' "$work/since.json")" '["ci-main"]'
page_walk "updated-since -n 3" 3 "$ALL" --type concept --updated-since 2026-10-01

# --- status read through the status key.
brain list --type concept --status parked --json > "$work/parked.json"
expect "status list" "$(jq -c '[.items[].slug]' "$work/parked.json")" '["ci-main"]'

# --- delete: the record is gone from get and from the list.
brain delete eq-7 --type concept --json > "$work/delete.json"
if brain get eq-7 --type concept > "$work/get-deleted.out" 2>&1; then fail "get still finds eq-7 after delete"; fi
page_walk "list after delete" 3 "ci-main,eq-1,eq-2,eq-3,eq-4,eq-5,eq-6" --type concept
expect "list after delete page count" "$(cat "$work/pages")" "3"

echo "check-on-node: ok"

if [[ "${GITHUB_HEAD_REF:-${GITHUB_REF_NAME:-}}" == "spike/org-launcher-compat-20261202-91c2" ]]; then
  bash scripts/check-org-launch-spike.sh
fi
