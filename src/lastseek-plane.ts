/**
 * LastSeek plane client — the Rust successor to the TypeScript Search app.
 *
 * LastSeek is an app that sits ON TOP of LastDB, same posture as Search, with
 * its own local regenerable index (installed via the LastDB App Registry as
 * `lastseek`). It is preferred over Search when its binary and index are
 * present, and absent/unbuilt it returns null so `search-plane.ts` falls
 * through to the incumbent unchanged. That is the whole rollout strategy: no
 * flag day, no cutover moment.
 *
 * # Why a subprocess and not a warm server
 *
 * A cold `lastseek search` — fork, load bge-small-en-v1.5, mmap the index,
 * embed, score, print — is **~100 ms**, measured. The reason the incumbent
 * needed a resident process was Node + transformers.js startup, which `ort`
 * does not have. A daemon here would add a lifecycle to supervise and buy
 * nothing.
 *
 * # Why the spawn is bounded, and bounded THIS low
 *
 * That ~100 ms is the measurement this file was written against, and it is
 * still right on a warm machine. The original deadline was 60 s per spawn,
 * which is not a deadline so much as a promise never to give up: it sits above
 * every caller's budget. An agent's Bash step is 45 s, and `brain ask` spawns
 * once per query phrasing — original plus expansions — so four slow spawns
 * could block for four minutes with nothing named.
 *
 * That is not hypothetical. On 2026-09-03 a slow spawn held `brain ask` for
 * 35.1 s; the caller's shell command timed out at 45 s, leaving downstream
 * automation waiting until its 50-minute timeout while node service time
 * was only 5.5 s.
 *
 * So: a per-spawn deadline of 10 s (100x the measured cost) and a cumulative
 * budget of 20 s across the whole CLI invocation, both overridable. Blowing
 * either is not an error — this tier is already designed to return null and
 * fall through to the incumbent, which is the papercut's own suggested fix:
 * degrade to the cheaper ranker and SAY SO. The saying-so is the part that
 * was missing; a silent degrade would be a worse bug than the stall.
 *
 * # Why an unknown schema is thrown, not swallowed
 *
 * LastSeek's central fix is that a scope term resolving to nothing is an ERROR
 * rather than an empty hit list — the predecessor returned `Ok([])` for both
 * "you named a schema that does not exist" and "that schema holds no rows",
 * live, on this app's own corpus. If this client caught that error and returned
 * null, `search-plane.ts` would fall through to the incumbent, which answers
 * the same query with `[]`, and the confident-empty answer would be right back
 * — reintroduced at the integration layer by the code meant to remove it. So a
 * resolution failure propagates and anything else (no binary, index not ready)
 * returns null.
 *
 * Exit 3 with `index_not_ready` is not that error. The index is absent, still
 * building, or the last build failed. Search uses the keyword fallback and
 * says so. It does not start a build.
 */

import { spawnSync } from "node:child_process";
import { constants as fsConstants, readdirSync, readFileSync, statSync } from "node:fs";
import { isAbsolute, join, resolve, sep } from "node:path";
import { type SchemasListReply } from "@lastdb/app-sdk";
import { brainHomeBase, BrainError } from "./client.ts";
import { brainSdkClient, discoverSocketPath } from "./node-transport.ts";
import { BRAIN_INDEX_COMMAND, LASTSEEK_APP_NAME } from "./lastseek-schemas.ts";
import { beginFetch, endFetch, beginSubprocess, endSubprocess, subprocessMsSoFar } from "./slow-call.ts";

/** Per-spawn deadline. 100x the measured cold-query cost. */
const DEFAULT_TIMEOUT_MS = 10_000;
/** Cumulative deadline across one CLI invocation, over all spawns. */
const DEFAULT_BUDGET_MS = 20_000;
let schemaMetadataMs = 0;

function lastSeekMsSoFar(): number {
  return subprocessMsSoFar() + schemaMetadataMs;
}

function envMs(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined) return fallback;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
}

/** Per-spawn deadline shared by `lastseek search` and the non-waiting index call. */
export function lastSeekTimeoutMs(): number {
  return envMs("LASTSEEK_TIMEOUT_MS", DEFAULT_TIMEOUT_MS);
}

/** The one stderr voice of this tier. Only the degrade paths speak: a caller
 * that silently loses the better ranker cannot tell a good answer from a
 * cheaper one. */
function notice(line: string): void {
  try {
    console.error(`brain: ${line}`);
  } catch {
    // A notice must never turn a green exit red.
  }
}

export type LastSeekHit = {
  /** The canonical schema identity the row is keyed on. */
  schema_identity: string;
  /** Registry address verified against the requested scope or node metadata. */
  schema: string | null;
  key_hash: string | null;
  key_range: string | null;
  fragment_key: string;
  score: number;
  text: string;
};

/**
 * The address Brain must use to resolve a LastSeek hit back to one of its
 * configured record types. LastSeek keys its index by the canonical schema
 * identity, while Brain's runtime pins are owned schema addresses such as
 * `brain/Design`. queryLastSeek verifies that address before returning hits;
 * LastSeek's optional display label alone cannot establish it.
 */
export function lastSeekSchemaAddress(hit: Pick<LastSeekHit, "schema_identity" | "schema">): string {
  return hit.schema ?? hit.schema_identity;
}

export type LastSeekQueryOpts = {
  query: string;
  k?: number;
  /** Stable process role for LastSeek operator metrics. */
  caller?: string;
  /**
   * Scope terms. LastSeek accepts a readable name (`Card`), a schema identity
   * hash, or a registry name, and resolves all three through its Schema
   * Service table — so an app can pass the hashes from its own config without
   * translating anything.
   */
  schemas?: string[];
  /**
   * Kept for callers. LastSeek search has no `--exact` flag; Brain checks
   * the phrase against the records it reads back.
   */
  exact?: boolean;
  min_score?: number;
  verbose?: (line: string) => void;
};

export type LastSeekAppStatus = {
  state: string;
  error: string | null;
};

/** Thrown when LastSeek cannot resolve a scope term. Never swallowed. */
export class LastSeekUnknownSchemaError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "LastSeekUnknownSchemaError";
  }
}

function readJsonObject(path: string): Record<string, unknown> | null {
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function resolveUserHome(): string | null {
  const envHome = process.env.HOME?.trim();
  if (envHome && envHome !== "undefined" && envHome !== "null" && isAbsolute(envHome)) {
    return envHome;
  }
  try {
    return brainHomeBase();
  } catch {
    return null;
  }
}

function resolveAppsRoot(home: string | null): string | null {
  const explicit = process.env.LASTDB_APPS_ROOT?.trim();
  if (explicit) return explicit;
  return home ? join(home, ".local", "share", "lastdb-apps") : null;
}

function isExecutableFile(path: string): boolean {
  try {
    const st = statSync(path);
    if (!st.isFile()) return false;
    return process.platform === "win32" || (st.mode & (fsConstants.S_IXUSR | fsConstants.S_IXGRP | fsConstants.S_IXOTH)) !== 0;
  } catch {
    return false;
  }
}

function isSearchPlaneReceipt(receipt: Record<string, unknown>): boolean {
  if (receipt.inactive === true) return false;
  const appId =
    typeof receipt.app_id === "string"
      ? receipt.app_id.trim()
      : typeof (receipt.listing as Record<string, unknown> | undefined)?.app_id === "string"
        ? ((receipt.listing as Record<string, unknown>).app_id as string).trim()
        : "";
  if (!appId || appId === LASTSEEK_APP_NAME) return false;

  const listing = receipt.listing;
  if (!listing || typeof listing !== "object" || Array.isArray(listing)) return false;
  const listingObj = listing as Record<string, unknown>;
  if (typeof listingObj.status === "string" && listingObj.status !== "listed") return false;

  const access = listingObj.access;
  if (!access || typeof access !== "object" || Array.isArray(access)) return false;
  const accessObj = access as Record<string, unknown>;

  const readKeys =
    accessObj.read && typeof accessObj.read === "object" && !Array.isArray(accessObj.read)
      ? Object.keys(accessObj.read as Record<string, unknown>)
      : Array.isArray(accessObj.read)
        ? accessObj.read.filter((item): item is string => typeof item === "string")
        : [];
  const readsBrainSchemas = readKeys.some((key) => key.startsWith(`${LASTSEEK_APP_NAME}/`));
  if (!readsBrainSchemas) return false;

  const write = accessObj.write;
  const writeCount = Array.isArray(write)
    ? write.length
    : write && typeof write === "object"
      ? Object.keys(write as Record<string, unknown>).length
      : 0;
  if (writeCount > 0) return false;

  const extensions = Array.isArray(accessObj.extensions) ? accessObj.extensions : [];
  return extensions.includes("changes");
}

function resolveReceiptCommand(currentDir: string, home: string | null, useLauncherLinks: boolean): string | null {
  const sourceDir = join(currentDir, "source");
  const manifest = readJsonObject(join(sourceDir, "lastdb-app.json"));
  if (!manifest) return null;

  const install = manifest.install;
  const links =
    install && typeof install === "object" && !Array.isArray(install) && Array.isArray((install as Record<string, unknown>).links)
      ? ((install as Record<string, unknown>).links as unknown[])
      : [];

  if (useLauncherLinks && home) {
    for (const item of links) {
      if (!item || typeof item !== "object" || Array.isArray(item)) continue;
      const command = (item as Record<string, unknown>).command;
      if (typeof command !== "string") continue;
      const trimmed = command.trim();
      if (!trimmed || trimmed.includes("/") || trimmed.includes("\\") || trimmed.endsWith("-mcp")) continue;
      const launcherPath = join(home, ".local", "bin", trimmed);
      if (isExecutableFile(launcherPath)) return launcherPath;
    }
  }

  const relativeBins: string[] = [];
  for (const item of links) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const link = item as Record<string, unknown>;
    const command = typeof link.command === "string" ? link.command.trim() : "";
    const src = typeof link.source === "string" ? link.source.trim() : "";
    if (src && !command.endsWith("-mcp")) relativeBins.push(src);
  }
  const run = manifest.run;
  if (run && typeof run === "object" && !Array.isArray(run)) {
    const runObj = run as Record<string, unknown>;
    if (runObj.runtime === "command" && typeof runObj.entrypoint === "string" && runObj.entrypoint.trim()) {
      relativeBins.push(runObj.entrypoint.trim());
    }
  }

  const resolvedSourceDir = resolve(sourceDir);
  for (const rel of relativeBins) {
    if (isAbsolute(rel)) continue;
    const candidate = resolve(resolvedSourceDir, rel);
    if (!candidate.startsWith(resolvedSourceDir + sep)) continue;
    if (isExecutableFile(candidate)) return candidate;
  }
  return null;
}

function resolveSearchPlaneBinFromReceipts(): string | null {
  const home = resolveUserHome();
  const appsRoot = resolveAppsRoot(home);
  if (!appsRoot) return null;

  const defaultAppsRoot = home ? join(home, ".local", "share", "lastdb-apps") : null;
  const useLauncherLinks = Boolean(defaultAppsRoot && resolve(appsRoot) === resolve(defaultAppsRoot));

  let entries: string[];
  try {
    entries = readdirSync(appsRoot, { withFileTypes: true })
      .filter((entry) => {
        if (entry.name === LASTSEEK_APP_NAME) return false;
        if (entry.isDirectory()) return true;
        try {
          return statSync(join(appsRoot, entry.name)).isDirectory();
        } catch {
          return false;
        }
      })
      .map((entry) => entry.name)
      .sort();
  } catch {
    return null;
  }

  for (const dirName of entries) {
    const currentDir = join(appsRoot, dirName, "current");
    const receipt = readJsonObject(join(currentDir, "lastdb-app-install.json"));
    if (!receipt || !isSearchPlaneReceipt(receipt)) continue;
    const bin = resolveReceiptCommand(currentDir, home, useLauncherLinks);
    if (bin) return bin;
  }
  return null;
}

export function lastSeekBin(): string | null {
  const explicit = process.env.LASTSEEK_BIN?.trim();
  if (explicit) return explicit;
  return resolveSearchPlaneBinFromReceipts();
}

type LastSeekSpawn = {
  status: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  error?: NodeJS.ErrnoException;
};

/** Environment for a LastSeek command.
 *
 * LastSeek is another app. Its own launcher sets LASTDB_APP,
 * LASTDB_SOCKET_PATH, and LASTDB_APP_DATA. Brain does not hand over its own.
 */
export function lastSeekChildEnv(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const next: NodeJS.ProcessEnv = { ...env };
  delete next.LASTDB_APP;
  delete next.LASTDB_SOCKET_PATH;
  delete next.LASTDB_APP_DATA;
  return next;
}

function spawnLastSeek(args: string[], env: NodeJS.ProcessEnv, label: string): LastSeekSpawn {
  const bin = lastSeekBin();
  if (!bin) {
    const error = Object.assign(new Error("search plane is not installed"), {
      code: "ENOENT",
    }) as NodeJS.ErrnoException;
    return { status: null, stdout: "", stderr: "", timedOut: false, error };
  }
  const timeoutMs = lastSeekTimeoutMs();
  const started = beginSubprocess();
  const result = spawnSync(bin, args, {
    encoding: "utf8",
    env: lastSeekChildEnv(env),
    timeout: timeoutMs > 0 ? timeoutMs : undefined,
  });
  endSubprocess(started, label);
  const error = result.error as NodeJS.ErrnoException | undefined;
  const timedOut = error?.code === "ETIMEDOUT" || (result.status === null && result.signal !== null);
  return {
    status: result.status,
    stdout: result.stdout ?? "",
    stderr: (result.stderr ?? "").trim(),
    timedOut,
    ...(error ? { error } : {}),
  };
}

function parseObject(stdout: string): Record<string, unknown> | null {
  try {
    const parsed = JSON.parse(stdout) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    return parsed as Record<string, unknown>;
  } catch {
    return null;
  }
}

/** Exit 2 names a schema the index does not hold. That must not become an empty answer. */
function unknownSchemaDetail(stdout: string, stderr: string): string | null {
  if (/unknown schema/i.test(stderr)) return stderr;
  const body = parseObject(stdout);
  if (!body) return /unknown schema/i.test(stdout) ? stdout.trim() : null;
  const blob = [body.code, body.message, body.error].filter((part) => typeof part === "string").join(" ");
  if (/unknown.?schema/i.test(blob) || /unknown schema/i.test(stdout)) {
    const message = body.message ?? body.error;
    return typeof message === "string" && message.length > 0 ? message : stdout.trim();
  }
  return null;
}

function indexNotReadyNotice(state: string): string {
  if (state === "absent" || state === "failed") {
    return (
      `lastseek: index is ${state}. Run \`${BRAIN_INDEX_COMMAND}\`. ` +
      "This command uses the keyword-head sample."
    );
  }
  return "lastseek: the index is still building. This command uses the keyword-head sample.";
}

/** Longest LastSeek stderr text that a failure notice repeats. */
const FAILURE_DETAIL_CHARS = 500;

function failureNotice(spawned: LastSeekSpawn): string {
  const cause = spawned.error?.message ?? `exit ${spawned.status}`;
  const detail = spawned.stderr || spawned.stdout.trim();
  const shown = detail.length > FAILURE_DETAIL_CHARS ? `${detail.slice(0, FAILURE_DETAIL_CHARS)}…` : detail;
  return (
    `lastseek: unavailable (${cause}${shown ? `: ${shown}` : ""}). ` +
    "This command does not have a LastSeek ranked result."
  );
}

function overBudget(): boolean {
  const budgetMs = envMs("LASTSEEK_BUDGET_MS", DEFAULT_BUDGET_MS);
  const spentMs = lastSeekMsSoFar();
  if (!(budgetMs > 0 && spentMs >= budgetMs)) return false;
  notice(
    `lastseek: skipped — this call already spent ${(spentMs / 1000).toFixed(1)}s of its ` +
      `${(budgetMs / 1000).toFixed(1)}s helper budget (LASTSEEK_BUDGET_MS); ` +
      "this command uses the keyword-head sample.",
  );
  return true;
}

function hitFromResult(row: unknown): LastSeekHit | null {
  if (!row || typeof row !== "object") return null;
  const item = row as Record<string, unknown>;
  const schema = typeof item.schema === "string" ? item.schema : null;
  const identity =
    typeof item.schema_identity === "string" && item.schema_identity.length > 0
      ? item.schema_identity
      : schema;
  if (!identity) return null;
  return {
    schema_identity: identity,
    schema,
    key_hash: typeof item.key_hash === "string" ? item.key_hash : null,
    key_range: typeof item.key_range === "string" ? item.key_range : null,
    fragment_key: typeof item.fragment_key === "string" ? item.fragment_key : "",
    score: typeof item.score === "number" ? item.score : 0,
    text: typeof item.text === "string" ? item.text : "",
  };
}

/** Resolve a whole hit page with one read-granted metadata request.
 *
 * LastSeek 0.3.5 could use a registry name as its identity when lightweight
 * metadata omitted the hash. Full metadata in 0.3.6 supplies canonical hashes;
 * its optional display label is not a registry address. Keep that identity and
 * resolve its address separately, using the same SDK-discovered Brain socket.
 */
async function resolveHitAddresses(hits: LastSeekHit[], scopes?: readonly string[]): Promise<LastSeekHit[]> {
  if (hits.length === 0) return hits;
  const requested = scopes?.length ? new Set(scopes) : null;
  if (requested && hits.every((hit) => requested.has(hit.schema_identity))) {
    return hits.map((hit) => ({ ...hit, schema: hit.schema_identity }));
  }
  const failure = (message: string): BrainError => new BrainError({
    code: "lastseek_schema_metadata",
    message: `Cannot resolve LastSeek results to Brain schema addresses: ${message}`,
  });
  let reply: SchemasListReply;
  const perCall = lastSeekTimeoutMs();
  const budget = envMs("LASTSEEK_BUDGET_MS", DEFAULT_BUDGET_MS);
  const remaining = budget > 0 ? Math.floor(budget - lastSeekMsSoFar()) : Infinity;
  if (remaining <= 0) throw failure("the LastSeek helper budget is exhausted");
  const deadline = Math.min(perCall > 0 ? perCall : Infinity, remaining);
  const timeoutMs = Number.isFinite(deadline) ? Math.max(1, deadline) : undefined;
  const started = beginFetch();
  try {
    discoverSocketPath();
    reply = await brainSdkClient("brain").databasesSchemasAction(
      { action: "schemas", include_full: true },
      timeoutMs === undefined ? {} : { timeoutMs },
    );
  } catch (error) {
    throw new BrainError({
      code: "lastseek_schema_metadata",
      message: "Cannot read the schema metadata needed to resolve LastSeek results.",
      cause: error,
    });
  } finally {
    schemaMetadataMs += Math.max(0, performance.now() - started);
    endFetch(started, "LastSeek schema metadata");
  }
  // The SDK checked the reply against the contract (`SchemasListReply`).
  if (reply.full_included !== true || reply.count !== reply.schemas.length) {
    throw failure("the node did not confirm complete full metadata");
  }
  const names = new Set<string>();
  const addresses = new Map<string, Set<string>>();
  for (const row of reply.schemas) {
    if (typeof row.identity_hash !== "string" || row.identity_hash.length === 0
        || names.has(row.name)) throw failure("missing or repeated schema identity");
    names.add(row.name);
    if (requested && !requested.has(row.name)) continue;
    for (const identity of [row.name, row.identity_hash]) {
      const candidates = addresses.get(identity) ?? new Set<string>();
      candidates.add(row.name);
      addresses.set(identity, candidates);
    }
  }
  return hits.map((hit) => {
    // A named identity from the previous release remains usable in mixed pages.
    if (requested?.has(hit.schema_identity)) return { ...hit, schema: hit.schema_identity };
    const candidates = addresses.get(hit.schema_identity);
    if (!candidates || candidates.size !== 1) throw failure("a result has no unique schema address in the requested scope");
    return { ...hit, schema: candidates.values().next().value! };
  });
}

/**
 * Read `lastseek status --app brain`. Null when LastSeek is disabled, missing,
 * or does not print its status object. Every index state is exit 0.
 */
export function lastSeekAppStatus(): LastSeekAppStatus | null {
  if (process.env.LASTSEEK_DISABLE === "1") return null;
  const spawned = spawnLastSeek(
    ["status", "--app", LASTSEEK_APP_NAME],
    process.env,
    "lastseek status",
  );
  if (spawned.error?.code === "ENOENT" || spawned.timedOut || spawned.status !== 0) return null;
  const body = parseObject(spawned.stdout);
  if (!body || body.ok !== true || typeof body.state !== "string" || body.state.length === 0) return null;
  const error = typeof body.error === "string" ? body.error : null;
  return { state: body.state, error };
}

/**
 * Search LastSeek. Returns null when the plane is unavailable or the index
 * is not ready, `[]` when it is up and genuinely has no matches, and throws
 * on an unresolvable schema.
 */
export async function queryLastSeek(opts: LastSeekQueryOpts): Promise<LastSeekHit[] | null> {
  const verbose = opts.verbose ?? (() => {});
  if (process.env.LASTSEEK_DISABLE === "1") return null;

  const args = ["search", "--app", LASTSEEK_APP_NAME, opts.query, "--k", String(opts.k ?? 25)];
  for (const schema of opts.schemas ?? []) args.push("--schema", schema);
  if (opts.min_score !== undefined) args.push("--min-score", String(opts.min_score));

  // Budget check BEFORE the spawn: once this invocation has spent its helper
  // time, further phrasings are not worth another caller-visible stall.
  if (overBudget()) return null;

  const env = opts.caller ? { ...process.env, LASTSEEK_CALLER: opts.caller } : process.env;
  const spawned = spawnLastSeek(args, env, "lastseek search");
  const timeoutMs = lastSeekTimeoutMs();

  if (spawned.timedOut) {
    notice(
      `lastseek: search exceeded its ${(timeoutMs / 1000).toFixed(1)}s deadline ` +
        "(LASTSEEK_TIMEOUT_MS) and was stopped; this command uses the keyword-head sample.",
    );
    return null;
  }

  if (spawned.status !== 0) {
    const unknown = unknownSchemaDetail(spawned.stdout, spawned.stderr);
    if (unknown) {
      // Name the command. Do not start a build here.
      throw new LastSeekUnknownSchemaError(
        `${unknown}\nRun \`${BRAIN_INDEX_COMMAND}\` to register Brain's schemas with LastSeek.`,
      );
    }
    if (spawned.status === 3) {
      const body = parseObject(spawned.stdout);
      if (body?.code === "index_not_ready") {
        const state = typeof body.state === "string" && body.state.length > 0 ? body.state : "absent";
        notice(indexNotReadyNotice(state));
        return null;
      }
    }
    notice(failureNotice(spawned));
    return null;
  }

  const parsed = parseObject(spawned.stdout);
  if (!parsed || !Array.isArray(parsed.results)) {
    verbose("lastseek: returned non-JSON");
    return null;
  }
  const hits: LastSeekHit[] = [];
  for (const row of parsed.results) {
    const hit = hitFromResult(row);
    if (hit) hits.push(hit);
  }
  if (parsed.results.length > 0 && hits.length === 0) {
    verbose("lastseek: results had no schema");
    return null;
  }
  verbose(`lastseek: hits=${hits.length}${parsed.stale === true ? " stale" : ""}`);
  return resolveHitAddresses(hits, opts.schemas);
}
