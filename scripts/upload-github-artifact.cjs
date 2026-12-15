#!/usr/bin/env node
"use strict";

const { DefaultArtifactClient } = require("@actions/artifact");
const { existsSync, readdirSync, statSync } = require("node:fs");
const { join, relative, resolve } = require("node:path");

function collectFiles(root) {
  const abs = resolve(root);
  if (!existsSync(abs)) {
    return [];
  }
  const stat = statSync(abs);
  if (stat.isFile()) {
    return [abs];
  }
  const files = [];
  for (const entry of readdirSync(abs, { withFileTypes: true })) {
    const path = join(abs, entry.name);
    if (entry.isDirectory()) {
      files.push(...collectFiles(path));
    } else if (entry.isFile()) {
      files.push(path);
    }
  }
  return files;
}

async function main() {
  const name = process.argv[2];
  const roots = process.argv.slice(3);
  if (!name || roots.length === 0) {
    console.error("usage: upload-github-artifact.cjs NAME PATH...");
    process.exit(2);
  }
  const files = roots.flatMap((root) => collectFiles(root));
  if (files.length === 0) {
    console.error("no files to upload");
    process.exit(1);
  }
  const commonRoot = resolve(".");
  const client = new DefaultArtifactClient();
  const response = await client.uploadArtifact(
    name,
    files.map((file) => relative(commonRoot, file)),
    commonRoot,
  );
  if (!response.ok) {
    console.error(`artifact upload failed: ${response.errorMessage ?? "unknown"}`);
    process.exit(1);
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});