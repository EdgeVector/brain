#!/usr/bin/env python3
"""Install LastSeek in an owned generated home for Brain node-proof."""
import hashlib
import json
import os
import shutil
import signal
import subprocess
from pathlib import Path

root = Path(os.environ["BRAIN_OPERATION_ROOT"]).resolve(strict=True)
home = root / "registry-home"
home.mkdir(mode=0o700)
launchers = home / ".local/bin"
launchers.mkdir(parents=True, mode=0o700)
cli = shutil.which("lastdb")
if cli is None:
    raise RuntimeError("The verified native LastDB CLI is missing")
(launchers / "lastdb").symlink_to(Path(cli).resolve(strict=True))
for name in (".cargo", ".rustup"):
    original = Path(os.environ["HOME"]) / name
    if original.is_dir():
        (home / name).symlink_to(original)
environment = {
    key: value
    for key, value in os.environ.items()
    if not key.startswith(("GH_TOKEN", "GITHUB_TOKEN", "OBS_", "SENTRY_", "OTEL_"))
}
overrides = [
    f"HOME={home}",
    f"LASTDB_APPS_ROOT={home}/.local/share/lastdb-apps",
    f"PATH={launchers}:{os.environ['PATH']}",
    "LAST_STACK_APPS_OFF=1",
]
cleanup = root / "captures/semantic-install-cleanup.json"
groups_absent = True


def run(*arguments, timeout=900):
    global groups_absent
    cleanup.write_text(json.dumps({"groups_absent": False}) + "\n")
    command = [cli, "dev", "exec", "owner", "--", "env", *overrides, cli, *arguments]
    child = subprocess.Popen(
        command,
        env=environment,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
        start_new_session=True,
    )
    try:
        output, diagnostic = child.communicate(timeout=timeout)
    except subprocess.TimeoutExpired:
        os.killpg(child.pid, signal.SIGTERM)
        try:
            child.communicate(timeout=20)
        except subprocess.TimeoutExpired:
            os.killpg(child.pid, signal.SIGKILL)
            child.communicate(timeout=20)
        raise RuntimeError("The owned native installation command timed out") from None
    finally:
        try:
            os.killpg(child.pid, 0)
        except ProcessLookupError:
            pass
        else:
            groups_absent = False
        cleanup.write_text(json.dumps({"groups_absent": groups_absent}) + "\n")
    if not groups_absent:
        raise RuntimeError("An installation process group remains; preserve owned roots")
    if child.returncode:
        label = "-".join(arguments[:3])
        (root / f"captures/{label}-failure.json").write_text(
            json.dumps(
                {
                    "operation": label,
                    "exit_code": child.returncode,
                    "diagnostic_sha256": hashlib.sha256(diagnostic.encode()).hexdigest(),
                    "diagnostic_bytes": len(diagnostic.encode()),
                }
            )
            + "\n"
        )
        raise RuntimeError(f"Native signed dependency operation {label} failed ({child.returncode})")
    return json.loads(output)


catalog = run("app", "list", "lastseek", "--catalog-entry", "--env", "prod", "--channel", "next", "--json")
run("app", "install", "lastseek", "--env", "prod", "--channel", "next", "--accept-install", "--json")
receipt = json.loads(
    (home / ".local/share/lastdb-apps/lastseek/current/lastdb-app-install.json").read_text()
)
if receipt.get("sha") != catalog.get("sha") or receipt.get("version") != catalog.get("app_version"):
    raise RuntimeError("The signed catalog changed or installed receipt differs; qualify again")
facts = {
    key: catalog.get(key)
    for key in (
        "app_id",
        "app_version",
        "sha",
        "api_version",
        "publisher_account",
        "publisher_key",
        "lastdb_build",
        "access",
        "dependencies",
    )
}
facts.update(
    installed_source=receipt["sha"],
    installed_version=receipt["version"],
    launcher=str(launchers / "lastseek"),
    scope="native signed PROD next install on generated owner",
)
binary = home / ".local/share/lastdb-apps/lastseek/current/source/dist/lastseek"
facts["installed_binary_sha256"] = hashlib.sha256(binary.read_bytes()).hexdigest()
(root / "captures/lastseek-install.json").write_text(json.dumps(facts, indent=2) + "\n")
with open(os.environ["GITHUB_ENV"], "a", encoding="utf-8") as output:
    output.write(f"BRAIN_SEMANTIC_HOME={home}\n")