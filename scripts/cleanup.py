"""Explicit storage cleanup of one generated node, through the `lastdb` command.

`lastdb admin storage cleanup --wait --json` answers with the cleanup receipt once the cleanup is complete.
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
            key = name + "_" + measure
            if receipt["completed_through"][key] < receipt["target"][key]:
                raise RuntimeError(f"cleanup did not cover its {name} target")
    if not receipt.get("request_id") or receipt.get("completed_at") is None:
        raise RuntimeError("cleanup lacks a durable request identity or completion time")


def request_and_wait(session):
    """Run the cleanup on the session's node, wait for it, and return its validated receipt."""
    receipt = session.lastdb("admin", "storage", "cleanup", "--wait", "--json", "--timeout", "300")
    validate(receipt)
    return receipt
