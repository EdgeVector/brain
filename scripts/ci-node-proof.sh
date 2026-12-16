#!/usr/bin/env bash
# Brain node-proof on the LastDB channel from app-lastdb-gates (development or release).
set -euo pipefail

cd "$(dirname "$0")/.."

test -n "${BRAIN_OPERATION_ROOT:-}"
test -n "${LASTDB_CHANNEL:-}"

capture_name="brain-release-capture-${LASTDB_CHANNEL}-${GITHUB_RUN_ID}-${GITHUB_RUN_ATTEMPT}"
upload_done=0
cleanup_done=0

upload_captures() {
  if [[ "$upload_done" -eq 1 ]]; then
    return 0
  fi
  if [[ ! -d "$BRAIN_OPERATION_ROOT/captures" ]]; then
    return 0
  fi
  upload_done=1
  # Evidence only. Shared app-lastdb-gates@d449647f is contents:read, so
  # ACTIONS_RUNTIME_TOKEN is unavailable here; the product proof already ran.
  if ! bash scripts/upload-github-artifact.sh "$capture_name" "$BRAIN_OPERATION_ROOT/captures"; then
    echo "Capture artifact upload skipped (no ACTIONS_RUNTIME_TOKEN under shared gates)." >>"$GITHUB_STEP_SUMMARY"
  fi
}

node_cleanup() {
  if [[ "$cleanup_done" -eq 1 ]]; then
    return 0
  fi
  cleanup_done=1
  if [[ -d "${BRAIN_OPERATION_ROOT}/registry-home" ]]; then
    if ! python3 - <<'PY'
import json
import os
from pathlib import Path

root = Path(os.environ["BRAIN_OPERATION_ROOT"]) / "captures"
for name in ("semantic-install-cleanup.json", "semantic-cleanup.json"):
    path = root / name
    if not path.is_file() or json.loads(path.read_text()).get("groups_absent") is not True:
        raise RuntimeError("Semantic process cleanup is unverified; preserve the owned session and roots")
builder = root / "semantic-builders/builder-cleanup.json"
if not builder.is_file() or json.loads(builder.read_text()).get("result") != "verified_owned_builder_absence":
    raise RuntimeError("Detached builder absence is unverified; preserve the owned session and roots")
PY
    then
      lastdb dev down || true
      if [[ -x "$BRAIN_OPERATION_ROOT/api5/lastdb" ]]; then
        "$BRAIN_OPERATION_ROOT/api5/lastdb" dev --session brain-api5 down || true
      fi
      echo 'Semantic ownership is unverified; node stopped and owned data retained.' >>"$GITHUB_STEP_SUMMARY"
      return 1
    fi
  fi
  lastdb dev down --delete
  if [[ -x "$BRAIN_OPERATION_ROOT/api5/lastdb" ]]; then
    "$BRAIN_OPERATION_ROOT/api5/lastdb" dev --session brain-api5 down --delete
  fi
  echo 'Owned generated LastDB sessions stopped and deleted.' >>"$GITHUB_STEP_SUMMARY"
}

remove_owned_root() {
  python3 - <<'PY'
import os
import shutil
from pathlib import Path

root = Path(os.environ["BRAIN_OPERATION_ROOT"]).resolve(strict=True)
info = root.stat()
if (
    root.is_symlink()
    or root.resolve() != root
    or info.st_uid != os.getuid()
    or info.st_dev != int(os.environ["BRAIN_OPERATION_DEVICE"])
    or info.st_ino != int(os.environ["BRAIN_OPERATION_INODE"])
):
    raise RuntimeError("The owned temporary root was replaced; retaining it")
shutil.rmtree(root)
if os.path.lexists(root):
    raise RuntimeError("The owned temporary root remains")
with open(os.environ["GITHUB_STEP_SUMMARY"], "a", encoding="utf-8") as summary:
    summary.write("Owned temporary source, configuration and capture paths removed after upload.\n")
PY
}

on_exit() {
  local status=$?
  upload_captures
  if [[ $status -ne 0 && "$cleanup_done" -eq 0 ]]; then
    node_cleanup || true
  fi
  return "$status"
}

trap on_exit EXIT

previous=cf35e41b8c3efa0d666e97d7f0655eb558370db3
git init --quiet "$BRAIN_OPERATION_ROOT/previous-source"
git -C "$BRAIN_OPERATION_ROOT/previous-source" remote add origin https://github.com/EdgeVector/brain.git
git -C "$BRAIN_OPERATION_ROOT/previous-source" fetch --quiet --depth 1 origin "$previous"
git -C "$BRAIN_OPERATION_ROOT/previous-source" checkout --quiet --detach FETCH_HEAD
git clone --quiet --no-hardlinks "$PWD" "$BRAIN_OPERATION_ROOT/registry-source"
test "$(git -C "$BRAIN_OPERATION_ROOT/previous-source" rev-parse HEAD)" = "$previous"
test "$(git -C "$BRAIN_OPERATION_ROOT/registry-source" rev-parse HEAD)" = "$(git rev-parse HEAD)"
printf 'Brain node-proof on LastDB %s `%s` (`%s`).\nPrevious source: %s\nCandidate source: %s\n' \
  "$LASTDB_CHANNEL" "${LASTDB_VERSION:-}" "${LASTDB_REVISION:-}" \
  "$previous" "$(git rev-parse HEAD)" >>"$GITHUB_STEP_SUMMARY"

# The previous release speaks app API 5. Seed and exercise it on its own
# verified node, then copy the generated home through LastDB's migration CLI.
bash scripts/fetch-lastdb-api5.sh "$BRAIN_OPERATION_ROOT/api5"
old_cli="$BRAIN_OPERATION_ROOT/api5/lastdb"
"$old_cli" dev --session brain-api5 up --json
"$old_cli" dev --session brain-api5 install owner "$BRAIN_OPERATION_ROOT/previous-source"
"$old_cli" dev --session brain-api5 exec --as-app brain owner -- bash scripts/run-manifest-steps.sh prepare "$BRAIN_OPERATION_ROOT/registry-source"
"$old_cli" dev --session brain-api5 exec --as-app brain owner -- bash scripts/run-manifest-steps.sh prepare "$BRAIN_OPERATION_ROOT/previous-source"
"$old_cli" dev --session brain-api5 exec --as-app brain owner -- bash scripts/run-manifest-steps.sh probe "$BRAIN_OPERATION_ROOT/previous-source"
old_data="$("$old_cli" dev --session brain-api5 exec --as-app brain owner -- sh -c 'printf %s "$LASTDB_APP_DATA"')"
old_socket="$("$old_cli" dev --session brain-api5 status --json | jq -er '.nodes[] | select(.name == "owner") | .socket')"
"$old_cli" dev --session brain-api5 exec --as-app brain owner -- env LASTSEEK_BIN="$LASTSEEK_BIN" \
  bun "$BRAIN_OPERATION_ROOT/registry-source/scripts/capture-on-node.mjs" previous "$BRAIN_OPERATION_ROOT/previous-source"

lastdb dev up --json
new_socket="$(lastdb dev status --json | jq -er '.nodes[] | select(.name == "owner") | .socket')"
lastdb home copy --source-socket "$old_socket" --target-socket "$new_socket" \
  --files-dir "$BRAIN_OPERATION_ROOT/copied-files" --report "$BRAIN_OPERATION_ROOT/captures/home-copy.json"
lastdb home verify --source-socket "$old_socket" --target-socket "$new_socket" \
  --report "$BRAIN_OPERATION_ROOT/captures/home-verify.json"
lastdb dev install owner "$BRAIN_OPERATION_ROOT/registry-source"
new_data="$(lastdb dev exec --as-app brain owner -- sh -c 'printf %s "$LASTDB_APP_DATA"')"
# The app's configuration belongs to its generated app folder. Preserve it
# across the home copy, and update the capture's path to that same config.
cp "$old_data/config.json" "$new_data/config.json"
OLD_DATA="$old_data" NEW_DATA="$new_data" python3 - <<'PYCONFIG'
import json
import os
from pathlib import Path

root = Path(os.environ["BRAIN_OPERATION_ROOT"])
state = root / "state.json"
value = json.loads(state.read_text())
if value.get("config") != str(Path(os.environ["OLD_DATA"]).resolve() / "config.json"):
    raise RuntimeError("The prior capture does not name the copied configuration")
value["config"] = str(Path(os.environ["NEW_DATA"]).resolve() / "config.json")
state.write_text(json.dumps(value) + "\n")
PYCONFIG
lastdb dev exec --as-app brain owner -- bash scripts/run-manifest-steps.sh probe "$BRAIN_OPERATION_ROOT/registry-source"
lastdb dev exec --as-app brain owner -- env LASTSEEK_BIN="$LASTSEEK_BIN" \
  bun "$BRAIN_OPERATION_ROOT/registry-source/scripts/capture-on-node.mjs" candidate "$BRAIN_OPERATION_ROOT/registry-source"
lastdb dev down
lastdb dev up --json
lastdb dev exec --as-app brain owner -- env LASTSEEK_BIN="$LASTSEEK_BIN" \
  bun "$BRAIN_OPERATION_ROOT/registry-source/scripts/capture-on-node.mjs" reopened "$BRAIN_OPERATION_ROOT/registry-source"

python3 scripts/ci-node-proof-semantic-install.py
export BRAIN_SEMANTIC_HOME="$(cat "$BRAIN_OPERATION_ROOT/semantic-home.path")"
python3 scripts/ci-node-proof-semantic-capture.py

node_cleanup
upload_captures
trap - EXIT
remove_owned_root
