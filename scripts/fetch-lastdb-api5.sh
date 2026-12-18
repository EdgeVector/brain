#!/usr/bin/env bash
# Fetch the verified API 5 nightly used by the upgrade and latency proofs.
set -euo pipefail
directory="${1:?destination directory}"
tag=nightly-20261215-a31034580
revision=a31034580bcbdcbfff66170c2c928f4c81124091
archive_sha=ed2da26d0da5146bfccbe3b14a5be83bb543ea6a2eba15c0b38dbe3b796b45bb
# app-ci-rules-ok: The pre-upgrade app requires this exact API 5 release.
asset=lastdb-aarch64-apple-darwin
test "$(uname -s)-$(uname -m)" = Darwin-arm64
mkdir "$directory"
gh release download "$tag" -R EdgeVector/lastdb -D "$directory" \
  -p "$asset.tar.gz" -p "$asset.manifest.json" -p SHA256SUMS.txt
(
  cd "$directory"
  grep " $asset.tar.gz\$" SHA256SUMS.txt | shasum -a 256 --check --status
  test "$(shasum -a 256 "$asset.tar.gz" | cut -d' ' -f1)" = "$archive_sha"
  tar -xzf "$asset.tar.gz"
)
manifest="$directory/$asset.manifest.json"
test "$(jq -er .source_git_oid "$manifest")" = "$revision"
# app-ci-rules-ok: Verify both executable hashes against the pinned release before either can run.
for name in lastdb lastdbd; do
  want="$(jq -er --arg name "$name" '.binaries[] | select(.name == $name) | .sha256' "$manifest")"
  have="$(shasum -a 256 "$directory/$name" | cut -d' ' -f1)"
  test "$want" = "$have"
done
