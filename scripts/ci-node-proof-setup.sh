#!/usr/bin/env bash
# Prepare an owned Brain operation root for ci-node-proof (app-lastdb-gates setup-command).
set -euo pipefail

python3 - <<'PY'
import os
from pathlib import Path

root = Path(os.environ["RUNNER_TEMP"]).resolve(strict=True) / "brain-operation"
root.mkdir(mode=0o700)
info = root.stat()
with open(os.environ["GITHUB_ENV"], "a", encoding="utf-8") as env:
    env.write(f"BRAIN_OPERATION_ROOT={root}\n")
    env.write(f"LASTSEEK_BIN={root}/absent-lastseek\n")
    env.write(f"BRAIN_OPERATION_DEVICE={info.st_dev}\n")
    env.write(f"BRAIN_OPERATION_INODE={info.st_ino}\n")
PY