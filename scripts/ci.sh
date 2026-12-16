#!/usr/bin/env bash
# Merge gate for brain: shell syntax, frozen install, typecheck. It runs no tests (deleted 2026-10-09).
set -euo pipefail

cd "$(dirname "$0")/.."
shopt -s nullglob 2>/dev/null || true

echo "== shell syntax =="
for f in bin/* scripts/*.sh; do
  [ -f "$f" ] || continue
  case "$f" in
    *.sh|bin/brain|bin/brain-mcp)
      echo "bash -n $f"
      bash -n "$f"
      ;;
  esac
done

echo "== dependencies =="
bash scripts/bun-install-frozen.sh

echo "== typecheck =="
bun run typecheck

echo "== manifest (no named alternate key; exact marked fields) =="
python3 scripts/check-app-versioning.py
node --check scripts/capture-on-node.mjs
want_version="$(jq -r .version package.json)"
jq -e --arg version "$want_version" '
  def marks: .fields | with_entries(select(.value.key != null) | .value = .value.key);
  def newest: {"alternate_key": {"order_by": [{"field": "knowledge_record_updated_at", "order": "largest_first"}]}};
  def recent: {"knowledge_record_updated_at": {"sorted": "largest_first"}, "knowledge_record_status": newest};
  .app_id == "brain" and .version == $version and .app_api_version == 6
  and .dependencies == {"lastseek": "^0.8.0"}
  and (.schemas | all(.record_keys | has("alternates") | not))
  and (.schemas | all(.fields | type == "object" and all(.type != null)))
  and (.schemas | all((has("schema_type") or has("field_keys")) | not))
  and (.schemas | map(select((marks | length) > 0) | .name)
       == ["Design", "Task", "Concept", "Preference", "Reference", "Agent", "Project", "Spike", "Sop", "Decision"])
  and (.schemas | map(select(.name != "Task" and (marks | length) > 0) | marks == recent) | all)
  and (.schemas[] | select(.name == "Task") | marks == (recent + {"parent_design_slug": newest}))
  and (.schemas | map(select((marks | length) > 0) | .fields.knowledge_record_updated_at.type == "date_time") | all)
' lastdb-app.json >/dev/null || {
  echo "lastdb-app.json: wrong version/dependency map, a named alternate key, or invalid marked fields" >&2
  exit 1
}

echo "ci gate PASSED"
