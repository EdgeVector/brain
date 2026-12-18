#!/usr/bin/env python3
"""CI-only normal-app latency: the earlier app and this app, each on its own fresh home.

Each arm uses a verified LastDB nightly compatible with its app API. When the API changes, the comparison includes the daemon change.
"""
import argparse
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
# Each subprocess builds its own environment. Even a local status call can count a new home.
CI_TELEMETRY = {"CI": "true", "LASTDB_TELEMETRY": "off"}


def save(path, value):
    path.write_text(json.dumps(value, indent=2, sort_keys=True) + "\n")


def memory(pid):
    """Resident set size in bytes from `ps` (the same on macOS and Linux); 0 when the process has ended."""
    try:
        text = subprocess.run(["ps", "-o", "rss=", "-p", str(pid)], capture_output=True, text=True, timeout=10).stdout.strip()
        return int(text) * 1024 if text else 0
    except (ValueError, subprocess.TimeoutExpired):
        return 0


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
    environment.update(CI_TELEMETRY, LASTDB_ISOLATED_COPY="1", LASTDB_SUPPRESS_RECOVERY_PHRASE="1",
                       BRAIN_FORCE_FILE_KEYCHAIN="1",
                       BRAIN_CONFIG=str(destination / "config.json"),
                       LASTDB_SOCKET_PATH=str(node.socket) if node else "",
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


def lastdb(args, node, *arguments):
    """Run the release's `lastdb` program against this arm's owned node and return its JSON."""
    environment = {key: os.environ[key] for key in ("PATH", "HOME", "LANG") if key in os.environ}
    environment.update(CI_TELEMETRY, LASTDB_HOME=str(node.home), LASTDB_SOCKET_PATH=str(node.socket))
    cli = args.before_cli if node.revision == args.before_revision else args.cli
    result = subprocess.run([str(cli), *arguments], env=environment, stdin=subprocess.DEVNULL,
                            capture_output=True, text=True, timeout=600)
    if result.returncode:
        raise RuntimeError(f"lastdb {' '.join(arguments[:3])} failed ({result.returncode}): {result.stderr[-600:]}")
    return json.loads(result.stdout)


def verify_usage_off(args, node):
    usage = lastdb(args, node, "telemetry", "status", "--json")["usage"]
    if usage["enabled"] is not False or usage["install_id"] is not None:
        raise RuntimeError("The generated home has usage counts enabled or an install ID")


def finish_setup(args, node, contract, output):
    """Reclaim setup garbage once, outside the measured requests."""
    # A flush has no request body, so take its method from the same release as the daemon.
    flush = contract.route("dbFlush")
    flushed, _, _ = node.call(flush["path"], method=flush["method"])
    if flushed["durable"] is not True:
        raise RuntimeError("The app setup lacks a durable flush")
    save(output / "setup-cleanup.json", cleanup.request_and_wait(lambda *arguments: lastdb(args, node, *arguments)))


def place_app_schemas(node, contract, source):
    """Place lastdb-app.json on the owner socket the way the installer does.

    Outside `lastdb dev`, the lastdb CLI has no command that only places schemas
    from a source folder (`lastdb app dev-install` needs a `lastdb dev` session,
    and `lastdb app install` installs a signed catalog release). The installer
    sends each manifest entry once, and does not read the node first, as the
    contract request `AppDeclareSchemaRequest`:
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
    declare = contract.route("appsDeclareSchema")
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
            node.call(declare["path"], body, method=declare["method"])
        except RuntimeError as error:
            raise RuntimeError(f"schema '{name}' was refused: {error}") from error


def cloud_off(args, node, destination, phase):
    """The generated node keeps cloud sync off and has no saved connection.

    `cloud_sync` of `lastdb status --json`: disconnected, accepting no captures, and idle.
    """
    status = lastdb(args, node, "status", "--json")["cloud_sync"]
    if (status["connected"] is not False or status["captures_accepted"] is not False
            or status["payment_hold"] is not False or status["last_error"] is not None
            or status["databases"] != {}):
        raise RuntimeError("The generated node did not confirm that cloud sync stays OFF")
    if status["environment"] is not None:
        raise RuntimeError("The generated node has a cloud connection")
    save(destination / f"cloud-off-{phase}.json", status)


def observed_daemon(node, destination, release):
    """The daemon identity this arm actually ran: version reply, API version, and home format.

    A released daemon reports the version of its release manifest as `build`. The lastdb-node action
    verified that manifest against the tag, the programs and the source commit before this script ran.
    """
    reply = json.loads((destination / "version.json").read_text())  # the contract VersionReply
    if reply["build"] != release:
        raise RuntimeError("The actual daemon is not the selected LastDB release")
    return {"version": reply, "api_version": reply["api_version"], "home_format": node.home_format()}


def run_case(args, Node, contract, label, repeat):
    destination = args.output / f"{repeat:02d}-{label}"
    destination.mkdir()
    binary, revision, release = ((args.before_binary, args.before_revision, args.before_version) if label == "before"
                                 else (args.binary, args.revision, args.lastdb_version))
    node = Node(binary, revision, destination,
                temporary_directory=Path(os.environ["RUNNER_TEMP"]).resolve(), environment={
                    **CI_TELEMETRY,
                    "LASTDB_SELF_METRICS_TO_DB": "false",
                    "LASTDB_BYTE_BACKUP_V2_ENABLED": "false", "LASTDB_TTL_SWEEP": "0"})
    # The helper expects a `bench-<revision>` build unless the caller names the published version.
    node.version_marker = release
    result = {"label": label, "repeat": repeat, "results": []}
    try:
        node.start()
        verify_usage_off(args, node)
        cloud_off(args, node, destination, "start")
        # The installer places schemas before the app starts. Init no longer does.
        place_app_schemas(node, contract, args.baseline if label == "before" else args.candidate)
        app(args, node, destination, label, "setup")
        result["daemon"] = observed_daemon(node, destination, release)
        if args.mode == "read":
            seeded = app(args, node, destination, label, "seed")
            result.update(input_sha256=seeded["input_sha256"], body_bytes=seeded["body_bytes"])
        cloud_off(args, node, destination, "setup")
        finish_setup(args, node, contract, destination)
        node.stop()
        node.start()
        cloud_off(args, node, destination, "reopen")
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
                    # The stop requires the daemon's own shutdown receipt of a successful flush.
                    node.stop()
                    node.start()
                measured = app(args, node, destination, label, phase)
                if measured.get("failure") or any(not sample.get("verified") for sample in measured["samples"]):
                    raise RuntimeError("An operational mutation failed")
                result["results"].append({"operation": phase, "state": "operations", **measured})
                result.update(input_sha256=measured["input_sha256"], body_bytes=measured["body_bytes"])
                print(f"{destination.name}: {phase} complete", flush=True)
        cloud_off(args, node, destination, "final")
        verify_usage_off(args, node)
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
             f"Before daemon: LastDB nightly `{args.before_tag}` (`{args.before_revision}`). "
             f"After daemon: LastDB nightly `{args.lastdb_tag}` (`{args.revision}`).",
             "Each arm uses the daemon and contract compatible with its app API.",
             f"Observed daemons: before API `{daemons['before']['api_version']}`, home format `{daemons['before']['home_format']}`. "
             f"after API `{daemon['api_version']}`, home format `{daemon['home_format']}`.",
             "Each app creates its own generated home on a fresh daemon. No home is converted in place.",
             "Every generated home reported usage counts off and no install ID before and after the run.",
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


def validate_lastdb_release(tag: str, version: str, revision: str) -> None:
    if re.fullmatch(r"[0-9]+\.[0-9]+\.[0-9]+", version) and tag == "v" + version:
        return
    m_tag = re.fullmatch(r"nightly-(?P<date>[0-9]{8})-(?P<short>[0-9a-f]{8,40})$", tag)
    m_ver = re.fullmatch(
        r"[0-9]+\.[0-9]+\.[0-9]+-nightly\.(?P<date>[0-9]{8})\.g(?P<short>[0-9a-f]{8,40})$",
        version,
    )
    if (
        m_tag
        and m_ver
        and m_tag.group("date") == m_ver.group("date")
        and m_tag.group("short") == m_ver.group("short")
        and revision.startswith(m_tag.group("short"))
    ):
        return
    raise ValueError("lastdb tag, version, and revision must name the same stable or nightly release")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--mode", choices=("read", "operations"), required=True)
    for name in ("binary", "before-binary", "cli", "before-cli", "lastdb-source", "before-source", "baseline", "candidate", "output"):
        parser.add_argument("--" + name, type=Path, required=True)
    for name in ("revision", "lastdb-tag", "lastdb-version", "before-revision", "before-tag", "before-version",
                 "app-revision", "app-baseline-revision"):
        parser.add_argument("--" + name, required=True)
    parser.add_argument("--records", type=int, choices=(128, 1024, 1000), required=True)
    parser.add_argument("--body-bytes", type=int, default=0)
    parser.add_argument("--samples", type=int, default=5)
    parser.add_argument("--repeats", type=int, default=3)
    parser.add_argument("--worker-label", choices=("before", "after"), help=argparse.SUPPRESS)
    parser.add_argument("--worker-repeat", type=int, help=argparse.SUPPRESS)
    args = parser.parse_args()
    if os.environ.get("GITHUB_ACTIONS") != "true" or platform.system() != "Darwin":
        parser.error("Measurements run only in macOS GitHub Actions (LastDB ships only the Apple silicon build)")
    if not 1 <= args.samples <= 20 or not 1 <= args.repeats <= 5:
        parser.error("Use 1..20 samples and 1..5 repeats")
    if args.mode == "read" and (args.records != 1000 or args.samples != 5 or args.repeats != 3 or args.body_bytes != 0):
        parser.error("Reads require 1000 records, original full bodies, five warm calls, and three repeats")
    if args.mode == "operations" and (args.body_bytes != 4096 or (args.records, args.repeats) not in ((128, 1), (1024, 3))):
        parser.error("Operations require 128 records once or 1024 records three times, with 4096-byte bodies")
    for value in (args.revision, args.before_revision, args.app_revision, args.app_baseline_revision):
        if not re.fullmatch(r"[0-9a-f]{40}", value):
            parser.error("Every source identity must be a full revision")
    for tag, release, revision in (
        (args.before_tag, args.before_version, args.before_revision),
        (args.lastdb_tag, args.lastdb_version, args.revision),
    ):
        try:
            validate_lastdb_release(tag, release, revision)
        except ValueError as error:
            parser.error(str(error))
    for root, revision in ((args.baseline, args.app_baseline_revision), (args.candidate, args.app_revision),
                           (args.lastdb_source, args.revision), (args.before_source, args.before_revision)):
        observed = subprocess.check_output(["git", "-C", str(root), "rev-parse", "HEAD"], text=True).strip()
        if observed != revision:
            parser.error("A source checkout differs from its selected revision")
    args.baseline, args.candidate = args.baseline.resolve(), args.candidate.resolve()
    args.driver = args.candidate / "scripts/brain_latency.mjs"
    if args.worker_label:
        if args.worker_repeat not in range(1, args.repeats + 1):
            parser.error("Invalid worker repeat")
        # Load each release's own contract and harness in a separate interpreter.
        source = args.before_source if args.worker_label == "before" else args.lastdb_source
        sys.path.insert(0, str(source.resolve() / "scripts/benchmarks"))
        from node import Node, contract
        run_case(args, Node, contract, args.worker_label, args.worker_repeat)
        return
    args.output.mkdir(parents=True, exist_ok=False)
    runs, failures = [], {}
    for repeat in range(1, args.repeats + 1):
        for label in (("before", "after") if repeat % 2 else ("after", "before")):
            # A failed arm stops its own later repeats. The other arm still runs, so CI shows
            # its result too. Any failure still fails this job after the loop.
            if label in failures:
                continue
            try:
                subprocess.run([sys.executable, str(Path(__file__).resolve()), *sys.argv[1:],
                                "--worker-label", label, "--worker-repeat", str(repeat)], check=True)
                metrics = args.output / f"{repeat:02d}-{label}" / "metrics.json"
                runs.append(json.loads(metrics.read_text()))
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
