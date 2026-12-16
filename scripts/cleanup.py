"""Explicit cleanup through the release's `lastdb admin storage cleanup` in the existing CI operation.

Previously imported from lastdb scripts/disk_v2/cleanup.py, removed in 9ae222b76.
`lastdb admin storage cleanup --wait --json` starts one cleanup request and prints its receipt.
"""


def validate(receipt):
    if (receipt.get("phase") != "complete" or receipt.get("complete") is not True
            or receipt.get("scope") != "already_deleted_records_in_active_main_and_cas_stores"
            or receipt.get("backup_copies_excluded") is not True
            or receipt.get("live_cas_orphan_repair_included") is not False
            or receipt.get("last_error") is not None):
        raise RuntimeError(f"cleanup lacks a scoped completion receipt: {receipt}")
    for name in ("main", "cas"):
        state = receipt[name]
        if state["tiered_runs"] or state["merging_runs"] or state["held_retired_bytes"]:
            raise RuntimeError(f"cleanup completed with unfinished {name} work")
        for measure in ("frontier", "generation"):
            # API 2 renamed each store's frontier to its head.
            key = name + "_" + ("head" if measure == "frontier" and "main_head" in receipt["target"] else measure)
            done, target = receipt["completed_through"][key], receipt["target"][key]
            if type(done) is not int or type(target) is not int or done < target:
                raise RuntimeError(f"cleanup did not cover its {name} target")
    completed = receipt.get("completed_at_ms", receipt.get("completed_at"))
    if not receipt.get("request_id") or completed is None:
        raise RuntimeError("cleanup lacks a durable request identity or completion time")


def request_and_wait(lastdb):
    """`lastdb` runs one `lastdb` command on the owned node and returns its JSON output."""
    receipt = lastdb("admin", "storage", "cleanup", "--wait", "--timeout", "300", "--json")
    validate(receipt)
    repeated = lastdb("admin", "storage", "cleanup", "--status", "--json")
    if repeated != receipt:
        raise RuntimeError("the completed cleanup receipt changed when read again")
    return receipt
