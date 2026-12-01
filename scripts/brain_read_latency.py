#!/usr/bin/env python3
"""CI-only normal-app latency: the earlier app and this app, each on its own fresh home.

Both arms run the same daemon: the latest lastdb nightly. The comparison measures the app change only.
"""
import argparse
import ctypes
import json
import math
import os
from pathlib import Path
import platform
import re
import statistics
import subprocess
import sys
import time

import cleanup

OPERATIONS = ("get", "first_page", "all_summaries", "all_records", "snapshot_counts",
              "bulk_selection", "migration_read", "search_fallback")


def save(path, value):
    path.write_text(json.dumps(value, indent=2, sort_keys=True) + "\n")


class _TaskInfo(ctypes.Structure):
    """Apple proc_taskinfo. Resident size is the second field, in bytes."""

    _fields_ = [
        ("virtual_size", ctypes.c_uint64), ("resident_size", ctypes.c_uint64),
        ("total_user", ctypes.c_uint64), ("total_system", ctypes.c_uint64),
        ("threads_user", ctypes.c_uint64), ("threads_system", ctypes.c_uint64),
        ("policy", ctypes.c_int32), ("faults", ctypes.c_int32), ("pageins", ctypes.c_int32),
        ("cow_faults", ctypes.c_int32), ("messages_sent", ctypes.c_int32),
        ("messages_received", ctypes.c_int32), ("syscalls_mach", ctypes.c_int32),
        ("syscalls_unix", ctypes.c_int32), ("csw", ctypes.c_int32), ("threadnum", ctypes.c_int32),
        ("numrunning", ctypes.c_int32), ("priority", ctypes.c_int32),
    ]


_PROC_PIDTASKINFO = 4
_libproc = None


def memory(pid):
    """Resident bytes of one owned process. A missed sample is zero and does not lower a peak."""
    global _libproc
    if _libproc is None:
        library = ctypes.CDLL("/usr/lib/libproc.dylib", use_errno=True)
        library.proc_pidinfo.argtypes = [
            ctypes.c_int, ctypes.c_int, ctypes.c_uint64, ctypes.c_void_p, ctypes.c_int]
        library.proc_pidinfo.restype = ctypes.c_int
        _libproc = library
    info = _TaskInfo()
    written = _libproc.proc_pidinfo(pid, _PROC_PIDTASKINFO, 0, ctypes.byref(info), ctypes.sizeof(info))
    if written < _TaskInfo.resident_size.offset + ctypes.sizeof(ctypes.c_uint64):
        return 0
    return int(info.resident_size)


def app(args, node, destination, label, phase, samples=0, tag=None):
    settings = {"label": label, "baseline": str(args.baseline), "candidate": str(args.candidate),
                "socket": str(node.socket) if node else None, "config": str(destination / "config.json"),
                "records": args.records, "samples": samples, "bodyBytes": args.body_bytes}
    name = tag or phase
    settings_path, output = destination / f"{name}-settings.json", destination / f"{name}.json"
    save(settings_path, settings)
    environment = {key: value for key, value in os.environ.items()
                   if not key.startswith(("LASTDB", "FOLD", "BRAIN", "LASTSEEK", "SENTRY", "OTEL"))
                   and key not in ("GH_TOKEN", "GITHUB_TOKEN", "ANTHROPIC_API_KEY")}
    environment.update(LASTDB_ISOLATED_COPY="1", LASTDB_SUPPRESS_RECOVERY_PHRASE="1",
                       BRAIN_FORCE_FILE_KEYCHAIN="1",
                       BRAIN_CONFIG=str(destination / "config.json"),
                       BRAIN_FOLDDB_SOCKET=str(node.socket) if node else "",
                       LASTSEEK_BIN=str(destination / "absent-lastseek"),
                       LAST_STACK_HEARTBEATS_FILE=str(destination / "absent-heartbeats"))
    peak_node, peak_client = 0, 0
    with (destination / f"{name}.log").open("w") as log:
        process = subprocess.Popen(["bun", str(args.driver), phase, str(settings_path), str(output)],
                                   env=environment, stdin=subprocess.DEVNULL, stdout=log, stderr=log)
        try:
            deadline = time.monotonic() + 3600
            while process.poll() is None:
                if node and (not node.process or node.process.poll() is not None):
                    raise RuntimeError("The owned daemon exited during an app operation")
                if time.monotonic() >= deadline:
                    raise RuntimeError(f"{label}/{phase} exceeded its operation deadline")
                peak_client = max(peak_client, memory(process.pid))
                if node:
                    peak_node = max(peak_node, node.memory_bytes() or 0)
                time.sleep(.05)
            if process.returncode:
                raise RuntimeError(f"{label}/{phase} failed; inspect its CI log and result")
        finally:
            if process.poll() is None:
                process.terminate()
                try:
                    process.wait(timeout=10)
                except subprocess.TimeoutExpired:
                    process.kill()
                    process.wait(timeout=5)
    result = json.loads(output.read_text())
    result.update(node_peak_sampled_bytes=peak_node, client_peak_sampled_bytes=peak_client)
    save(output, result)
    return result


def finish_setup(node, output):
    """Reclaim setup garbage once, outside the measured requests."""
    flushed, _, _ = node.call("/api/db/flush", {})
    if flushed.get("durable") is not True:
        raise RuntimeError("The app setup lacks a durable flush")
    save(output / "setup-cleanup.json", cleanup.request_and_wait(node))


def place_app_schemas(node, source):
    """Place lastdb-app.json on the owner socket the way the installer does.

    The lastdb CLI has no command that only places schemas from a source folder.
    `lastdb app install` installs a signed catalog release. The installer posts
    each manifest entry once, and does not read the node first:

        POST /api/apps/declare-schema
        {"app_id": <app id>, "schema": <entry with retention removed>}

    Retention, when the entry has it, is a sibling of schema. The node names
    the schema `<app id>/<name>`. The same definition already in place succeeds.
    """
    manifest = json.loads((Path(source) / "lastdb-app.json").read_text())
    app_id = manifest.get("app_id")
    schemas = manifest.get("schemas")
    if not isinstance(app_id, str) or not app_id or "/" in app_id:
        raise RuntimeError("lastdb-app.json app_id must be a non-empty name without '/'")
    if not isinstance(schemas, list):
        raise RuntimeError("manifest schemas must be a list of schema declarations")
    for entry in schemas:
        if not isinstance(entry, dict):
            raise RuntimeError("schema declaration is not an object")
        schema = dict(entry)
        name = schema.get("name") or "<unnamed>"
        retention = schema.pop("retention", None)
        body = {"app_id": app_id, "schema": schema}
        if retention is not None:
            body["retention"] = retention
        try:
            node.call("/api/apps/declare-schema", body)
        except RuntimeError as error:
            raise RuntimeError(f"schema '{name}' was refused: {error}") from error


def cloud_off(node, destination, phase):
    """The generated node keeps cloud sync off and has no saved connection.

    The nightly daemon no longer serves `/api/sync/byte-backup-v2`. The same fact is
    `cloud_sync` on `GET /api/status`: disconnected, accepting no captures, and idle.
    """
    status = node.call("/api/status")[0]["status"]["cloud_sync"]
    if (status.get("connected") is not False or status.get("captures_accepted") is not False
            or status.get("payment_hold") is not False or status.get("last_error") is not None
            or status.get("databases") != {}):
        raise RuntimeError("The generated node did not confirm that cloud sync stays OFF")
    if "environment" not in status or status["environment"] is not None:
        raise RuntimeError("The generated node has a cloud connection")
    save(destination / f"cloud-off-{phase}.json", status)


def nightly_node(Node):
    """The lastdb helper Node, accepting a nightly build of its own source revision.

    The helper requires a `bench-<revision>` build. A nightly reports `<core>-nightly.<date>.g<oid9>`,
    so this check replaces that one and still binds the running daemon to the selected source.
    """
    class NightlyNode(Node):
        def start(self):
            try:
                super().start()
            except RuntimeError as error:
                if ("differs from the selected revision" not in str(error)
                        or self.process is None or self.process.poll() is not None):
                    raise
            version = json.loads((self.output / "version.json").read_text())
            if "-nightly." not in json.dumps(version) or f".g{self.revision[:9]}" not in json.dumps(version):
                raise RuntimeError("The actual daemon version is not the nightly of the selected revision")

        def memory_bytes(self):
            # The fetched helper reads /proc. Sample the daemon the same way as the client.
            if self.process is None or self.process.poll() is not None:
                return None
            return memory(self.process.pid) or None

    return NightlyNode


def observed_daemon(node, destination):
    """The daemon identity this arm actually ran: version reply, API version, and home format."""
    version = json.loads((destination / "version.json").read_text())
    reply = version.get("data", version) if isinstance(version, dict) else {}
    return {"version": reply, "api_version": reply.get("api_version"), "home_format": node.home_format()}


def run_case(args, Node, label, repeat):
    destination = args.output / f"{repeat:02d}-{label}"
    destination.mkdir()
    binary, revision = ((args.before_binary, args.before_revision) if label == "before"
                        else (args.binary, args.revision))
    node = Node(binary, revision, destination,
                temporary_directory=Path(os.environ["RUNNER_TEMP"]).resolve(), environment={
                    "LASTDB_SELF_METRICS_TO_DB": "false",
                    "LASTDB_BYTE_BACKUP_V2_ENABLED": "false", "LASTDB_TTL_SWEEP": "0"})
    result = {"label": label, "repeat": repeat, "results": []}
    try:
        node.start()
        cloud_off(node, destination, "start")
        # The installer places schemas before the app starts. Init no longer does.
        place_app_schemas(node, args.baseline if label == "before" else args.candidate)
        app(args, node, destination, label, "setup")
        result["daemon"] = observed_daemon(node, destination)
        if args.mode == "read":
            seeded = app(args, node, destination, label, "seed")
            result.update(input_sha256=seeded["input_sha256"], body_bytes=seeded["body_bytes"])
        cloud_off(node, destination, "setup")
        finish_setup(node, destination)
        node.stop()
        node.start()
        cloud_off(node, destination, "reopen")
        if args.mode == "read":
            for operation in OPERATIONS:
                node.stop()
                node.start()
                for state, count in (("restart", 1), ("warm", args.samples)):
                    measured = app(args, node, destination, label, operation, count, f"{operation}-{state}")
                    if measured["input_sha256"] != result["input_sha256"] or measured["body_bytes"] != result["body_bytes"]:
                        raise RuntimeError("The app read corpus changed")
                    if len(measured["samples"]) != count or any(not sample.get("verified") for sample in measured["samples"]):
                        raise RuntimeError("The app read lacks complete valid samples")
                    result["results"].append({"operation": operation, "state": state, **measured})
                print(f"{destination.name}: {operation} complete", flush=True)
        else:
            for phase in ("create", "update", "delete", "verify", "partial", "reopen_partial"):
                if phase in ("verify", "reopen_partial"):
                    if node.call("/api/db/flush", {})[0].get("durable") is not True:
                        raise RuntimeError("The operational checkpoint lacks a durable flush")
                    node.stop()
                    node.start()
                measured = app(args, node, destination, label, phase)
                if measured.get("failure") or any(not sample.get("verified") for sample in measured["samples"]):
                    raise RuntimeError("An operational mutation failed")
                result["results"].append({"operation": phase, "state": "operations", **measured})
                result.update(input_sha256=measured["input_sha256"], body_bytes=measured["body_bytes"])
                print(f"{destination.name}: {phase} complete", flush=True)
        cloud_off(node, destination, "final")
        result["cloud_sync_off"] = True
        result["disk"] = node.disk_breakdown()
        save(destination / "metrics.json", result)
        return result
    finally:
        node.close()


def summarize(args, runs):
    def percentile(samples, fraction):
        ordered = sorted(sample["elapsed_ms"] for sample in samples)
        return ordered[math.ceil(len(ordered) * fraction) - 1]

    rows = []
    operations = OPERATIONS if args.mode == "read" else ("create", "update", "delete", "partial")
    states = ("restart", "warm") if args.mode == "read" else ("operations",)
    daemons = {}
    for label in ("before", "after"):
        observed = {(run["daemon"]["api_version"], run["daemon"]["home_format"])
                    for run in runs if run["label"] == label}
        if len(observed) != 1:
            raise RuntimeError(f"The {label} arm observed inconsistent daemon formats or APIs")
        api_version, home_format = observed.pop()
        daemons[label] = {"api_version": api_version, "home_format": home_format}
    if args.before_revision == args.revision and any(
            daemons["before"][name] != daemons["after"][name] for name in ("api_version", "home_format")):
        raise RuntimeError("The same daemon must expose the same format and API in both arms")
    daemon = daemons["after"]
    lines = [f"## Brain {args.mode} comparison: {args.records:,} records", "",
             f"Before app: `{args.app_baseline_revision}`. After app: `{args.app_revision}`.",
             f"Before daemon: `{args.before_tag}` (`{args.before_revision}`). After daemon: `{args.lastdb_tag}` (`{args.revision}`).",
             "The comparison measures the app change only.",
             f"Observed daemon: API `{daemon['api_version']}`, home format `{daemon['home_format']}`.",
             "Each app creates its own generated home on a fresh daemon. No home is converted in place.",
             "Canonical definitions remain shared. Record values belong to each schema.",
             f"Paired repeats: {args.repeats}. Each pair uses equal generated records and full body bytes.",
             "Restart uses the same generated files and a fresh daemon. The OS file cache is not cleared.",
             "Warm calls follow the restart call. Process startup and module import are outside operation latency.",
             "Each creation, update, delete, and partial sample contains one record, as `brain put` writes it.",
             "Latency changes are advisory. Missing operations, failed values, incomplete samples, or failed uploads stop the gate.", "",
             "| Operation | State | Before p50 ms | After p50 ms | Before p95 ms | After p95 ms | Calls before / after |",
             "|---|---|---:|---:|---:|---:|---:|"]
    for operation in operations:
        for state in states:
            cells = []
            for label in ("before", "after"):
                records = [record for run in runs if run["label"] == label
                           for record in run["results"] if record["operation"] == operation and record["state"] == state]
                if len(records) != args.repeats:
                    raise RuntimeError("The comparison lacks a complete paired cell")
                samples = [sample for record in records for sample in record["samples"]]
                if not samples or any(not sample.get("verified") for sample in samples):
                    raise RuntimeError("The comparison contains missing or failed samples")
                expected = (args.repeats * (1 if state == "restart" else args.samples)) if args.mode == "read" else args.repeats * {
                    "create": args.records, "update": args.records // 4, "delete": 8, "partial": 64}[operation]
                if len(samples) != expected:
                    raise RuntimeError("The operation count differs from the declared workload")
                cells.append({"p50_ms": percentile(samples, .5), "p95_ms": percentile(samples, .95),
                              "p99_ms": percentile(samples, .99), "samples": len(samples),
                              "requests_per_operation": statistics.median(sample["requests"] for sample in samples),
                              "response_bytes": statistics.median(sample["response_bytes"] for sample in samples),
                              "node_peak_sampled_bytes": max(record["node_peak_sampled_bytes"] for record in records),
                              "client_peak_sampled_bytes": max(record["client_peak_sampled_bytes"] for record in records)})
            before, after = cells
            rows.append({"operation": operation, "state": state, "before": before, "after": after})
            lines.append(f"| {operation} | {state} | {before['p50_ms']:.3f} | {after['p50_ms']:.3f} | "
                         f"{before['p95_ms']:.3f} | {after['p95_ms']:.3f} | {before['samples']} / {after['samples']} |")
    if len({run["input_sha256"] for run in runs}) != 1 or len({run["body_bytes"] for run in runs}) != 1:
        raise RuntimeError("The paired generated corpora differ")
    lines += ["", "Each read verifies exact generated membership and selected field values, including full bodies where requested.",
              "Bulk selection previews deletion without a write. Migration read measures the real app source read.",
              "The keyword fallback uses the real app with LastSeek absent. It does not claim LastSeek latency.",
              "Operational runs verify the body value across title edits, deletion membership, exact counts, "
              "and restart recovery.",
              "Both arms use normal app initialization." if args.mode == "operations" else
              "Every read cell includes one restart call and five warm calls per paired repeat.",
              "LastDB's own benchmark CI measures daemon changes separately.",
              "Raw profiles, response sizes, memory samples, disk sizes, and source identities remain in CI artifacts.",
              "No primary data, primary copy, local benchmark, or test suite participates."]
    save(args.output / "comparison.json", {"records": args.records, "app_before": args.app_baseline_revision,
         "app_after": args.app_revision, "lastdb_tag": args.lastdb_tag, "lastdb_revision": args.revision,
         "before_lastdb_tag": args.before_tag, "before_lastdb_revision": args.before_revision,
         "daemons": daemons, "daemon_api_version": daemon["api_version"], "daemon_home_format": daemon["home_format"],
         "rows": rows, "runs": runs})
    summary = "\n".join(lines) + "\n"
    (args.output / "summary.md").write_text(summary)
    with Path(os.environ["GITHUB_STEP_SUMMARY"]).open("a") as output:
        output.write(summary)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--mode", choices=("read", "operations"), required=True)
    for name in ("binary", "before-binary", "lastdb-source", "baseline", "candidate", "output"):
        parser.add_argument("--" + name, type=Path, required=True)
    for name in ("revision", "lastdb-tag", "before-revision", "before-tag", "app-revision", "app-baseline-revision"):
        parser.add_argument("--" + name, required=True)
    parser.add_argument("--records", type=int, choices=(128, 1024, 1000), required=True)
    parser.add_argument("--body-bytes", type=int, default=0)
    parser.add_argument("--samples", type=int, default=5)
    parser.add_argument("--repeats", type=int, default=3)
    args = parser.parse_args()
    if (os.environ.get("GITHUB_ACTIONS") != "true"
            or platform.system() != "Darwin" or platform.machine() != "arm64"):
        parser.error("Measurements run only in Apple silicon GitHub Actions")
    if not 1 <= args.samples <= 20 or not 1 <= args.repeats <= 5:
        parser.error("Use 1..20 samples and 1..5 repeats")
    if args.mode == "read" and (args.records != 1000 or args.samples != 5 or args.repeats != 3 or args.body_bytes != 0):
        parser.error("Reads require 1000 records, original full bodies, five warm calls, and three repeats")
    if args.mode == "operations" and (args.body_bytes != 4096 or (args.records, args.repeats) not in ((128, 1), (1024, 3))):
        parser.error("Operations require 128 records once or 1024 records three times, with 4096-byte bodies")
    for value in (args.revision, args.before_revision, args.app_revision, args.app_baseline_revision):
        if not re.fullmatch(r"[0-9a-f]{40}", value):
            parser.error("Every source identity must be a full revision")
    for tag, revision in ((args.before_tag, args.before_revision), (args.lastdb_tag, args.revision)):
        if not re.fullmatch(rf"nightly-[0-9]{{8}}-{revision[:9]}", tag):
            parser.error("Each lastdb tag must name the nightly of its selected revision")
    for root, revision in ((args.baseline, args.app_baseline_revision), (args.candidate, args.app_revision),
                           (args.lastdb_source, args.revision)):
        observed = subprocess.check_output(["git", "-C", str(root), "rev-parse", "HEAD"], text=True).strip()
        if observed != revision:
            parser.error("A source checkout differs from its selected revision")
    args.baseline, args.candidate = args.baseline.resolve(), args.candidate.resolve()
    args.driver = args.candidate / "scripts/brain_latency.mjs"
    args.output.mkdir(parents=True, exist_ok=False)
    sys.path.insert(0, str(args.lastdb_source.resolve() / "scripts/benchmarks"))
    from node import Node
    Node = nightly_node(Node)

    runs, failures = [], {}
    for repeat in range(1, args.repeats + 1):
        for label in (("before", "after") if repeat % 2 else ("after", "before")):
            # A failed arm stops its own later repeats. The other arm still runs, so CI shows
            # its result too. Any failure still fails this job after the loop.
            if label in failures:
                continue
            try:
                runs.append(run_case(args, Node, label, repeat))
            except Exception as error:
                failures[label] = f"{label} repeat {repeat}: {error}"
                print(f"FAILED {failures[label]}", flush=True)
            save(args.output / "checkpoints.json", {"runs": runs, "failures": failures})
    if failures:
        with Path(os.environ["GITHUB_STEP_SUMMARY"]).open("a") as output:
            output.write(f"## Brain {args.mode} comparison: {args.records:,} records\n\n"
                         + "".join(f"- Failed: {failure}\n" for failure in failures.values())
                         + "".join(f"- Completed: {run['label']} repeat {run['repeat']}\n" for run in runs))
        raise RuntimeError("; ".join(failures.values()))
    summarize(args, runs)


if __name__ == "__main__":
    main()
