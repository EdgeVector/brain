#!/usr/bin/env bash
# Merge gate for brain: shell syntax, frozen install, typecheck. It runs no tests (deleted 2026-10-09).
set -euo pipefail

cd "$(dirname "$0")/.."
shopt -s nullglob 2>/dev/null || true

echo "== shell syntax =="
for f in .lastgit/*.sh bin/* scripts/*.sh; do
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
  def newest: {"alternate_key": {"order_by": [{"field": "knowledge_record_updated_at", "order": "largest_first"}]}};
  def recent: {"knowledge_record_updated_at": {"sorted": "largest_first"}, "knowledge_record_status": newest};
  .app_id == "brain" and .version == $version
  and (.dependencies | type == "object")
  and (.dependencies | to_entries | all(.value | type == "string" and length > 0))
  and (.schemas | all(.record_keys.alternates == {}))
  and (.schemas | all(. as $s | ($s.fields | all(. as $f | $s.field_types[$f] != null))))
  and (.schemas | all(. as $s | ($s.field_keys // {}) | keys | all(. as $k | $s.field_types[$k] != null)))
  and (.schemas | map(select(.field_keys != null) | .name)
       == ["Design", "Task", "Concept", "Preference", "Reference", "Agent", "Project", "Spike", "Sop", "Decision"])
  and (.schemas | map(select(.name != "Task" and .field_keys != null) | .field_keys == recent) | all)
  and (.schemas[] | select(.name == "Task") | .field_keys == (recent + {"parent_design_slug": newest}))
  and (.schemas | map(select(.field_keys != null) | .field_types.knowledge_record_updated_at == "DateTime") | all)
' lastdb-app.json >/dev/null || {
  echo "lastdb-app.json: wrong version/dependency map, a named alternate key, or invalid marked fields" >&2
  exit 1
}

echo "lastgit ci gate PASSED"
