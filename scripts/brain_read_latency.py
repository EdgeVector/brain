"""CI-only normal-app latency: the earlier app and this app, each on its own fresh `lastdb dev` node.

Each arm runs in its own `lastdb dev` session (`--session before`, `--session after`) with its own
checkout installed on it. Both arms run the same daemon: the newest lastdb nightly. The comparison
measures the app change only. Brain runs as the installed app (`lastdb dev exec --as-app brain`),
so it reaches the node through the app socket, the way the launcher runs it.
"""
import argparse
import json
import math
import os
from pathlib import Path
import platform
import re
import shutil
import statistics
import subprocess
import time

import cleanup

OPERATIONS = ("get", "first_page", "all_summaries", "all_records", "snapshot_counts",
              "bulk_selection", "migration_read", "search_fallback")
APP_ID = "brain"


def save(path, value):
    path.write_text(json.dumps(value, indent=2, sort_keys=True) + "\n")


def size_of(entry):
    """Bytes of a file, or of every file under a directory (the home of one generated node)."""
    if entry.is_file():
        return entry.stat().st_size
    return sum(size_of(child) for child in entry.iterdir() if not child.is_symlink() and not child.name.endswith(".sock"))


class Session:
    """One `lastdb dev` session with one node named owner. Every call runs from the same directory."""

    def __init__(self, name, directory, app_directory, environment):
        self.name, self.directory, self.app_directory = name, directory, app_directory
        self.environment = environment

    def dev(self, *arguments, check=True):
        result = subprocess.run(["lastdb", "dev", "--session", self.name, *arguments], cwd=self.directory,
                                env=self.environment, stdin=subprocess.DEVNULL, capture_output=True, text=True, timeout=600)
        if check and result.returncode:
            raise RuntimeError(f"lastdb dev {' '.join(arguments)} failed ({result.returncode}): {result.stderr.strip()[:500]}")
        return result

    def up(self):
        self.dev("up", "--json")
        self.dev("install", "owner", str(self.app_directory))

    def node(self):
        return json.loads(self.dev("status", "--json").stdout)["nodes"][0]

    def wait_ready(self, seconds=120):
        deadline = time.monotonic() + seconds
        while time.monotonic() < deadline:
            if self.node().get("ready"):
                return
            time.sleep(.5)
        raise RuntimeError("The node did not report ready")

    def restart(self):
        self.dev("stop", "owner")
        self.dev("start", "owner")
        self.wait_ready()

    def lastdb(self, *arguments):
        """One `lastdb` command on this node, as JSON."""
        return json.loads(self.dev("exec", "owner", "--", "lastdb", *arguments).stdout)

    def status(self):
        return self.lastdb("status", "--json")

    def warm_set_bytes(self):
        return self.status()["warm_set"]["used_bytes"]

    def start_app(self, command, environment, log):
        """The command as the installed app: the app socket, LASTDB_APP and the app folder."""
        assignments = [f"{key}={value}" for key, value in environment.items()]
        return subprocess.Popen(["lastdb", "dev", "--session", self.name, "exec", "--as-app", APP_ID, "owner", "--",
                                 "env", *assignments, *command], cwd=self.directory, env=self.environment,
                                stdin=subprocess.DEVNULL, stdout=log, stderr=log)

    def disk_breakdown(self):
        """Bytes of each top-level entry of the node's home (the path `lastdb dev status` names), and the total."""
        home = Path(self.node()["home"])
        entries = {entry.name: size_of(entry) for entry in sorted(home.iterdir())
                   if not entry.is_symlink() and not entry.name.endswith(".sock")}
        return {"total_bytes": sum(entries.values()), "entries": entries}

    def close(self):
        self.dev("down", "--delete", check=False)


def app(args, session, destination, label, phase, samples=0, tag=None):
    settings = {"label": label, "baseline": str(args.baseline), "candidate": str(args.candidate),
                "config": str(destination / "config.json"),
                "records": args.records, "samples": samples, "bodyBytes": args.body_bytes}
    name = tag or phase
    settings_path, output = destination / f"{name}-settings.json", destination / f"{name}.json"
    save(settings_path, settings)
    environment = {"BRAIN_LATENCY_CI": "1", "BRAIN_FORCE_FILE_KEYCHAIN": "1",
                   "BRAIN_CONFIG": str(destination / "config.json"),
                   "LASTSEEK_BIN": str(destination / "absent-lastseek"),
                   "LAST_STACK_HEARTBEATS_FILE": str(destination / "absent-heartbeats")}
    peak_node = 0
    with (destination / f"{name}.log").open("w") as log:
        process = session.start_app([shutil.which("bun") or "bun", str(args.driver), phase, str(settings_path), str(output)],
                                    environment, log)
        try:
            deadline = time.monotonic() + 3600
            while process.poll() is None:
                if time.monotonic() >= deadline:
                    raise RuntimeError(f"{label}/{phase} exceeded its operation deadline")
                peak_node = max(peak_node, session.warm_set_bytes())
                time.sleep(1)
            if process.returncode:
                raise RuntimeError(f"{label}/{phase} failed; inspect its CI log and result")
            peak_node = max(peak_node, session.warm_set_bytes())
        finally:
            if process.poll() is None:
                process.terminate()
                try:
                    process.wait(timeout=10)
                except subprocess.TimeoutExpired:
                    process.kill()
                    process.wait(timeout=5)
    result = json.loads(output.read_text())
    # node: bytes of records the node holds in memory (`lastdb status`, warm set). client: peak resident bytes the driver saw.
    result.update(node_peak_sampled_bytes=peak_node, client_peak_sampled_bytes=result.get("client_peak_bytes", 0))
    save(output, result)
    return result


def finish_setup(session, output):
    """Reclaim setup garbage once, outside the measured requests."""
    save(output / "setup-cleanup.json", cleanup.request_and_wait(session))


def cloud_off(session, destination, phase):
    """The generated node keeps cloud sync off and has no saved connection (`lastdb status --json`)."""
    status = session.status()["cloud_sync"]
    if status.get("connected") is not False or status.get("payment_hold") is not False or status.get("last_error") is not None:
        raise RuntimeError("The generated node did not confirm that cloud sync stays OFF")
    if status.get("environment") is not None:
        raise RuntimeError("The generated node has a cloud connection")
    save(destination / f"cloud-off-{phase}.json", {key: status.get(key) for key in
         ("connected", "payment_hold", "last_error", "environment", "captures_accepted")})


def observed_daemon(session):
    """The daemon build this arm actually ran."""
    return {"build": session.node()["build"], "daemon_build": session.status()["daemon_build"]}


def run_case(args, label, repeat):
    destination = args.output / f"{repeat:02d}-{label}"
    destination.mkdir()
    environment = {**os.environ, "LASTDB_SELF_METRICS_TO_DB": "false", "LASTDB_BYTE_BACKUP_V2_ENABLED": "false", "LASTDB_TTL_SWEEP": "0"}
    session = Session(label, args.candidate, args.baseline if label == "before" else args.candidate, environment)
    result = {"label": label, "repeat": repeat, "results": []}
    try:
        session.up()
        cloud_off(session, destination, "start")
        app(args, session, destination, label, "setup")
        result["daemon"] = observed_daemon(session)
        if args.mode == "read":
            seeded = app(args, session, destination, label, "seed")
            result.update(input_sha256=seeded["input_sha256"], body_bytes=seeded["body_bytes"])
        cloud_off(session, destination, "setup")
        finish_setup(session, destination)
        session.restart()
        cloud_off(session, destination, "reopen")
        if args.mode == "read":
            for operation in OPERATIONS:
                session.restart()
                for state, count in (("restart", 1), ("warm", args.samples)):
                    measured = app(args, session, destination, label, operation, count, f"{operation}-{state}")
                    if measured["input_sha256"] != result["input_sha256"] or measured["body_bytes"] != result["body_bytes"]:
                        raise RuntimeError("The app read corpus changed")
                    if len(measured["samples"]) != count or any(not sample.get("verified") for sample in measured["samples"]):
                        raise RuntimeError("The app read lacks complete valid samples")
                    result["results"].append({"operation": operation, "state": state, **measured})
                print(f"{destination.name}: {operation} complete", flush=True)
        else:
            for phase in ("create", "update", "delete", "verify", "partial", "reopen_partial"):
                if phase in ("verify", "reopen_partial"):
                    session.restart()
                measured = app(args, session, destination, label, phase)
                if measured.get("failure") or any(not sample.get("verified") for sample in measured["samples"]):
                    raise RuntimeError("An operational mutation failed")
                result["results"].append({"operation": phase, "state": "operations", **measured})
                result.update(input_sha256=measured["input_sha256"], body_bytes=measured["body_bytes"])
                print(f"{destination.name}: {phase} complete", flush=True)
        cloud_off(session, destination, "final")
        result["cloud_sync_off"] = True
        result["disk"] = session.disk_breakdown()
        save(destination / "metrics.json", result)
        return result
    finally:
        session.close()


def summarize(args, runs):
    def percentile(samples, fraction):
        ordered = sorted(sample["elapsed_ms"] for sample in samples)
        return ordered[math.ceil(len(ordered) * fraction) - 1]

    rows = []
    operations = OPERATIONS if args.mode == "read" else ("create", "update", "delete", "partial")
    states = ("restart", "warm") if args.mode == "read" else ("operations",)
    daemons = {}
    for label in ("before", "after"):
        observed = {(run["daemon"]["build"], run["daemon"]["daemon_build"]) for run in runs if run["label"] == label}
        if len(observed) != 1:
            raise RuntimeError(f"The {label} arm observed inconsistent daemon builds")
        build, daemon_build = observed.pop()
        daemons[label] = {"build": build, "daemon_build": daemon_build}
    if daemons["before"] != daemons["after"]:
        raise RuntimeError("The same daemon must run both arms")
    daemon = daemons["after"]
    lines = [f"## Brain {args.mode} comparison: {args.records:,} records", "",
             f"Before app: `{args.app_baseline_revision}`. After app: `{args.app_revision}`.",
             f"Daemon of both arms: `{args.lastdb_tag}` (`{args.revision}`), build `{daemon['build']}`.",
             "The comparison measures the app change only.",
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
         "daemons": daemons, "daemon_build": daemon["build"],
         "rows": rows, "runs": runs})
    summary = "\n".join(lines) + "\n"
    (args.output / "summary.md").write_text(summary)
    with Path(os.environ["GITHUB_STEP_SUMMARY"]).open("a") as output:
        output.write(summary)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--mode", choices=("read", "operations"), required=True)
    for name in ("baseline", "candidate", "output"):
        parser.add_argument("--" + name, type=Path, required=True)
    for name in ("revision", "lastdb-tag", "app-revision", "app-baseline-revision"):
        parser.add_argument("--" + name, required=True)
    parser.add_argument("--records", type=int, choices=(128, 1024, 1000), required=True)
    parser.add_argument("--body-bytes", type=int, default=0)
    parser.add_argument("--samples", type=int, default=5)
    parser.add_argument("--repeats", type=int, default=3)
    args = parser.parse_args()
    if os.environ.get("GITHUB_ACTIONS") != "true" or platform.system() != "Darwin":
        parser.error("Measurements run only in macOS GitHub Actions (LastDB ships only the Apple silicon nightly)")
    if shutil.which("lastdb") is None:
        parser.error("`lastdb` is not on PATH; fetch the nightly first")
    if not 1 <= args.samples <= 20 or not 1 <= args.repeats <= 5:
        parser.error("Use 1..20 samples and 1..5 repeats")
    if args.mode == "read" and (args.records != 1000 or args.samples != 5 or args.repeats != 3 or args.body_bytes != 0):
        parser.error("Reads require 1000 records, original full bodies, five warm calls, and three repeats")
    if args.mode == "operations" and (args.body_bytes != 4096 or (args.records, args.repeats) not in ((128, 1), (1024, 3))):
        parser.error("Operations require 128 records once or 1024 records three times, with 4096-byte bodies")
    for value in (args.revision, args.app_revision, args.app_baseline_revision):
        if not re.fullmatch(r"[0-9a-f]{40}", value):
            parser.error("Every source identity must be a full revision")
    for tag, revision in ((args.lastdb_tag, args.revision),):
        if not re.fullmatch(rf"nightly-[0-9]{{8}}-{revision[:9]}", tag):
            parser.error("Each lastdb tag must name the nightly of its selected revision")
    for root, revision in ((args.baseline, args.app_baseline_revision), (args.candidate, args.app_revision)):
        observed = subprocess.check_output(["git", "-C", str(root), "rev-parse", "HEAD"], text=True).strip()
        if observed != revision:
            parser.error("A source checkout differs from its selected revision")
    args.baseline, args.candidate = args.baseline.resolve(), args.candidate.resolve()
    args.driver = args.candidate / "scripts/brain_latency.mjs"
    args.output.mkdir(parents=True, exist_ok=False)

    runs, failures = [], {}
    for repeat in range(1, args.repeats + 1):
        for label in (("before", "after") if repeat % 2 else ("after", "before")):
            # A failed arm stops its own later repeats. The other arm still runs, so CI shows
            # its result too. Any failure still fails this job after the loop.
            if label in failures:
                continue
            try:
                runs.append(run_case(args, label, repeat))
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
