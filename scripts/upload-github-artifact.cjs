#!/usr/bin/env node
"use strict";

const { DefaultArtifactClient } = require("@actions/artifact");
const { existsSync, readdirSync, statSync } = require("node:fs");
const { dirname, join, resolve, sep } = require("node:path");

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

function under(root, file) {
  return file === root || file.startsWith(root + sep);
}

function commonRootFor(files) {
  let root = dirname(files[0]);
  for (const file of files.slice(1)) {
    while (!under(root, file)) {
      const parent = dirname(root);
      if (parent === root) {
        throw new Error(`no common root for artifact files under ${files[0]}`);
      }
      root = parent;
    }
  }
  return root;
}

async function main() {
  const name = process.argv[2];
  const roots = process.argv.slice(3);
  if (!name || roots.length === 0) {
    console.error("usage: upload-github-artifact.cjs NAME PATH...");
    process.exit(2);
  }
  // Absolute paths: @actions/artifact lstatSyncs each file as given (cwd if relative).
  const files = roots.flatMap((root) => collectFiles(root)).map((file) => resolve(file));
  if (files.length === 0) {
    console.error("no files to upload");
    process.exit(1);
  }
  // Captures live under RUNNER_TEMP; rootDirectory must parent every absolute path.
  const commonRoot = commonRootFor(files);
  const client = new DefaultArtifactClient();
  const response = await client.uploadArtifact(name, files, commonRoot);
  if (!response.ok) {
    console.error(`artifact upload failed: ${response.errorMessage ?? "unknown"}`);
    process.exit(1);
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
