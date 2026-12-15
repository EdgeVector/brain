#!/usr/bin/env python3
"""Capture Brain semantic operations through the registered LastSeek launcher."""
import os
import subprocess
import sys
from pathlib import Path

root = Path(os.environ["BRAIN_OPERATION_ROOT"]).resolve(strict=True)
home = Path(os.environ["BRAIN_SEMANTIC_HOME"]).resolve(strict=True)
installed = (home / ".local/share/lastdb-apps/lastseek/current/source").resolve(strict=True)
sys.path.insert(0, str(installed / "scripts"))
from capture_children import BuilderCleanup  # noqa: E402

output = root / "captures/semantic-builders"
output.mkdir(mode=0o700)
builders = BuilderCleanup(output)
builders.register(home / ".lastseek/apps/brain/index.log", installed / "dist/lastseek")
builders.observe()
command = [
    "lastdb",
    "dev",
    "exec",
    "--as-app",
    "brain",
    "owner",
    "--",
    "env",
    f"HOME={home}",
    f"LASTDB_APPS_ROOT={home}/.local/share/lastdb-apps",
    f"PATH={home}/.local/bin:{os.environ['PATH']}",
    f"LASTSEEK_BIN={home}/.local/bin/lastseek",
    "bun",
    str(root / "registry-source/scripts/capture-on-node.mjs"),
    "semantic",
    str(root / "registry-source"),
]
try:
    result = subprocess.run(command, check=False)
finally:
    builders.cleanup()
if result.returncode:
    raise RuntimeError("The real Brain semantic capture failed; inspect its curated artifact")