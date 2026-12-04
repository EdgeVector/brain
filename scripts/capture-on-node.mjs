// Capture ordinary CLI/MCP operations on the existing CI dev session for manual review.
// No fixtures, injected clocks, expected responses, or role/record assertion harness.
import { createHash, randomBytes } from "node:crypto";
import { readFileSync, realpathSync, writeFileSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { spawnSync } from "node:child_process";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

if (process.env.GITHUB_ACTIONS !== "true") throw new Error("Run this app operation in CI");
const [phase, sourceArgument] = process.argv.slice(2);
if (!["previous", "candidate", "reopened"].includes(phase) || !sourceArgument) {
  throw new Error("Usage: capture-on-node.mjs previous|candidate|reopened SOURCE");
}
const source = realpathSync(sourceArgument);
const work = join(realpathSync(process.env.RUNNER_TEMP), "brain-operation");
const evidence = join(work, "captures");
const configPath = join(realpathSync(process.env.LASTDB_APP_DATA), "config.json");
mkdirSync(evidence, { recursive: true });
const digest = (value) => createHash("sha256").update(value).digest("hex");
const manifest = JSON.parse(readFileSync(join(source, "lastdb-app.json"), "utf8"));
const report = { phase, version: manifest.version, operations: {} };
const save = () => writeFileSync(join(evidence, `${phase}.json`), JSON.stringify(report, null, 2) + "\n");
const environment = Object.fromEntries(Object.entries(process.env).filter(([name]) =>
  !/^(?:GH_TOKEN|GITHUB_TOKEN|ANTHROPIC_API_KEY|OBS_|SENTRY_|OTEL_)/.test(name)));
environment.BRAIN_CONFIG = configPath;

function recordMetadata(record) {
  const { body, ...metadata } = record;
  return { ...metadata, ...(typeof body === "string" ? {
    body_chars: body.length, body_sha256: digest(Buffer.from(body)),
  } : {}) };
}

function command(label, args, input, json = true) {
  const result = spawnSync(join(source, "bin/registry-brain"), args, {
    cwd: source, env: environment, input, encoding: "utf8", timeout: 120_000,
    maxBuffer: 4 * 1024 * 1024,
  });
  // Retain only results from generated records. Never capture environment/config/token bytes.
  const output = result.stdout?.trim() ?? "";
  let value;
  try { value = json && output ? JSON.parse(output) : output; }
  catch { throw new Error(`${label}: the normal JSON command returned an unreadable result`); }
  report.operations[label] = { exit_code: result.status, signal: result.signal,
    result: label.startsWith("get") && json ? recordMetadata(value) : value };
  save();
  if (result.error || result.status !== 0) throw new Error(`${label}: app command did not complete successfully`);
  return value;
}

let state;
try {
  command("version", ["--version"], undefined, false);
  if (phase === "previous") {
    const nonce = randomBytes(8).toString("hex");
    state = { slug: `release-${nonce}`, second: `reference-${nonce}`, decision: `decision-${nonce}`,
      design: `design-${nonce}`, task: `task-${nonce}`, keyword: `release${nonce}`, config: configPath };
    writeFileSync(join(work, "state.json"), JSON.stringify(state) + "\n", { flag: "wx", mode: 0o600 });
    command("init", ["init"], undefined, false);
    const body = `${state.keyword}\n${randomBytes(36_000).toString("base64")}\n`;
    command("put", ["put", state.slug, "--type", "concept", "--json"],
      `---\ntype: concept\ntitle: Generated release note\ntags: [release-capture]\n---\n${body}`);
    command("new", ["reference", "new", state.second, "--title", "Generated reference",
      "--body", randomBytes(24).toString("hex"), "--json"]);
    command("new_design", ["design", "new", state.design, "--body", randomBytes(16).toString("hex"), "--json"]);
    command("new_task", ["task", "new", state.task, "--design", state.design,
      "--body", randomBytes(16).toString("hex"), "--json"]);
    command("put_decision", ["put", state.decision, "--type", "decision", "--json"],
      `---\ntype: decision\nprogram: generated-release\ngate_slug: ${state.slug}\ndecided_by: generated-owner\ndecided_on: ${new Date().toISOString().slice(0, 10)}\n---\n${randomBytes(24).toString("hex")}\n`);
    const attachment = randomBytes(4096);
    writeFileSync(join(work, "attachment.bin"), attachment, { flag: "wx", mode: 0o600 });
    report.attachment_input_sha256 = digest(attachment);
    command("attach", ["attach", state.slug, join(work, "attachment.bin"), "--type", "concept", "--json"]);
  } else {
    state = JSON.parse(readFileSync(join(work, "state.json"), "utf8"));
    if (state.config !== configPath) throw new Error("The selected app configuration changed; refusing another home");
  }

  command("get_preserved", ["get", state.slug, "--type", "concept", "--json"]);
  command("get_reference", ["get", state.second, "--type", "reference", "--json"]);
  command("get_decision", ["get", state.decision, "--type", "decision", "--json"]);
  command("get_design", ["get", state.design, "--type", "design", "--json"]);
  command("get_task", ["get", state.task, "--type", "task", "--json"]);
  const page = command("list", ["list", "-n", "1", "--json"]);
  if (phase === "previous" && page.next_page) {
    state.cursor = page.next_page;
    writeFileSync(join(work, "state.json"), JSON.stringify(state) + "\n", { mode: 0o600 });
  }
  if (state.cursor) command("older_page", ["list", "--page", state.cursor, "-n", "1", "--json"]);
  command("search", ["search", state.keyword, "--json"]);
  command("ask", ["ask", state.keyword, "--json"]);
  command("attachments", ["attachments", state.slug, "--type", "concept", "--json"]);
  const output = join(dirname(configPath), `attachment-${phase}.bin`);
  command("attachment_get", ["attachment", "get", state.slug, "attachment.bin", "--type", "concept",
    "-o", output, "--json"]);
  report.attachment_output_sha256 = digest(readFileSync(output));

  if (phase === "candidate") {
    command("append", ["append", state.slug, "--type", "concept", "--json"], randomBytes(32).toString("hex") + "\n");
    command("tag", ["tag", state.slug, "--type", "concept", "--add", "stable-capture", "--json"]);
    command("status", ["status", state.slug, "parked", "--type", "concept"], undefined, false);
    command("link", ["link", state.slug, state.second, "--from-type", "concept", "--to-type", "reference", "--json"]);
    command("backlinks", ["backlinks", state.second, "--type", "reference", "--json"]);
    command("get_updated", ["get", state.slug, "--type", "concept", "--json"]);
  }

  const config = readFileSync(configPath);
  const parsed = JSON.parse(config);
  report.configuration = { path: configPath, sha256: digest(config),
    configVersion: parsed.configVersion, storageModel: parsed.storageModel,
    schemaHashes: parsed.schemaHashes, schemaIdentities: parsed.schemaIdentities,
    schemaFieldAliases: parsed.schemaFieldAliases };
  report.schema_definitions_sha256 = digest(JSON.stringify(manifest.schemas));
  report.key_definitions = manifest.schemas.map(({ name, record_keys, field_keys }) => ({ name, record_keys, field_keys }));
  report.selected_home = process.env.LASTDB_HOME;

  const client = new Client({ name: "brain-release-capture", version: "1.0.0" });
  const transport = new StdioClientTransport({ command: process.execPath,
    args: [join(source, "src/mcp/main.ts")], cwd: source, env: environment, stderr: "pipe" });
  // Drain without retaining arbitrary server diagnostics or raw secret material.
  transport.stderr?.on("data", () => {});
  let ownedPid, failure;
  try {
    await client.connect(transport);
    ownedPid = transport.pid;
    const tools = await client.listTools();
    report.mcp = { server: client.getServerVersion(), tools };
    save();
    const get = await client.callTool({ name: "brain_get", arguments: { slug: state.slug,
      type: "concept", body_limit: 100_000 } });
    report.mcp = { server: client.getServerVersion(), tools,
      get: { isError: get.isError ?? false,
        content_types: get.content?.map((item) => item.type),
        structuredContent: get.structuredContent ? recordMetadata(get.structuredContent) : undefined } };
    save();
    if (get.isError) throw new Error("The normal MCP record read returned an error");
    report.mcp.record_variants = {};
    for (const [type, slug] of [["reference", state.second], ["decision", state.decision],
      ["design", state.design], ["task", state.task]]) {
      const result = await client.callTool({ name: "brain_get", arguments: { slug, type } });
      report.mcp.record_variants[type] = { isError: result.isError ?? false,
        structuredContent: result.structuredContent ? recordMetadata(result.structuredContent) : undefined };
      save();
      if (result.isError) throw new Error("A normal MCP record read returned an error");
    }
  } catch (error) {
    ownedPid ??= transport.pid;
    if (phase === "previous") {
      // The exact accepted baseline has a known MCP output-schema defect.
      // Capture its actual protocol result; only the candidate is promoted.
      report.mcp ??= {};
      report.mcp.baseline_error = { type: error.constructor.name,
        ...(typeof error.code === "number" ? { code: error.code } : {}),
        diagnostic: error.message.replace(/https?:\/\/\S+/g, "[URL omitted]").slice(0, 1000) };
    } else failure = error;
  } finally {
    try {
      await client.close();
      const deadline = Date.now() + 5000;
      while (ownedPid) {
        try { process.kill(ownedPid, 0); }
        catch (error) { if (error.code === "ESRCH") break; throw error; }
        if (Date.now() >= deadline) throw new Error("The owned MCP child remains live after close");
        await new Promise((done) => setTimeout(done, 100));
      }
      report.mcp_child_cleanup = "exited";
    } catch (error) {
      throw failure ? new AggregateError([failure, error], "MCP operation and owned cleanup failed") : error;
    }
  }
  if (failure) throw failure;
  save();
  console.log(`Captured ${phase} CLI/MCP operations and owned MCP cleanup for manual review.`);
} catch (error) {
  report.failure = { type: error.constructor.name, operation_failed: true,
    ...(typeof error.code === "number" ? { code: error.code } : {}),
    ...(error.constructor.name === "McpError" ? {
      protocol_diagnostic: error.message.replace(/https?:\/\/\S+/g, "[URL omitted]").slice(0, 1000),
    } : {}) };
  save();
  throw new Error(`Brain ${phase} capture failed; inspect its curated CI artifact`, { cause: undefined });
}
