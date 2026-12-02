import {
  LASTSEEK_NOT_INSTALLED_LINE,
  requestLastSeekIndex,
} from "../lastseek-index.ts";
import { BRAIN_INDEX_COMMAND } from "../lastseek-schemas.ts";
import { syncOwnedModel } from "../owned-schema-init.ts";
// `brain init` writes a local config that pins every owned schema to its
// exact name (`brain/<Name>`). The installer places the schemas. Init does
// not probe identity, bootstrap a node, declare schemas, or request consent.

import { existsSync, readFileSync } from "node:fs";

import { discoveredSocketPathOrUndefined } from "../node-transport.ts";
import { isLoopbackNodeUrl, type Verbose } from "../client.ts";
import { UNIQUE_SCHEMAS } from "../schemas.ts";
import {
  CONFIG_VERSION,
  ConfigInvalidError,
  defaultConfigPath,
  tryReadConfig,
  writeConfig,
  type Config,
} from "../config.ts";
import {
  establishConsentInline,
  type EstablishConsentOptions,
  type EstablishConsentResult,
} from "./init-consent.ts";
import { resolvePrintSink } from "../format.ts";

export type InitOptions = {
  // Optional. When unset, the resolver uses the existing config URL or the default.
  nodeUrl?: string;
  configPath?: string;
  bootstrapName?: string;
  verbose?: Verbose;
  print?: (line: string) => void;
  // Retry controls:
  retryDelaysMs?: number[];
  sleep?: (ms: number) => Promise<void>;
  /** Preserve the existing init flag while confirming owner-socket access. */
  grantConsent?: boolean;
  // Inline consent controls (Step 6/6). When omitted, init
  // runs the real `establishConsentInline` against the configured node.
  consent?: Pick<
    EstablishConsentOptions,
    "store" | "transport" | "isTty" | "pollIntervalMs" | "sleep" | "maxWaitMs"
  >;
};

// Local Mini is Unix-socket only. DEFAULT_NODE_URL is a loopback marker
// (hostname only). It is not a TCP endpoint.
export const DEFAULT_NODE_URL = "http://127.0.0.1";



export type InitResult = {
  config: Config;
  bootstrapped: boolean;
  consent: EstablishConsentResult;
};

const STEPS = 3;

export async function runInit(opts: InitOptions): Promise<InitResult> {
  const print = resolvePrintSink(opts);
  const configPath = opts.configPath ?? defaultConfigPath();
  const priorConfig = existsSync(configPath) ? readFileSync(configPath, "utf8") : null;

  // `tryReadConfig` returns null when the file is absent but THROWS when it
  // exists with malformed contents (truncated JSON, missing field, unknown
  // configVersion from a downgrade, …). Without this catch the throw escapes
  // before any bootstrap work runs — and ConfigInvalidError's own message
  // tells the user to "Re-run `brain init`", trapping them in a dead-end
  // loop where the documented remedy can't recover. Init's whole job is to
  // write a valid config, so treat a corrupt existing file as a fresh init
  // (with a visible notice — silently overwriting user data is worse than
  // the loop).
  let existing: Config | null;
  try {
    existing = tryReadConfig(configPath);
  } catch (err) {
    if (err instanceof ConfigInvalidError) {
      print(`[init] existing config at ${configPath} is invalid (${err.message}) — discarding and re-initializing`);
      existing = null;
    } else {
      throw err;
    }
  }
  if (existing) {
    print(`[init] existing config at ${configPath} — verifying`);
  }

  const nodeUrl = resolveNodeUrl(opts, existing);
  // Always echo which node we're targeting and where the URL came from — a dev
  // re-running `init` to confirm "which node am I actually pointed at?" needs
  // the answer on every run.
  let nodeUrlSource: string;
  if (opts.nodeUrl) {
    nodeUrlSource = "from --node-url";
  } else if (existing) {
    nodeUrlSource = `from ${configPath}`;
  } else {
    nodeUrlSource = "default";
  }
  // The socket the SDK finds, for the lines that name the node.
  const socketPath = await discoveredSocketPathOrUndefined();
  print(`[1/${STEPS}] targeting node at ${formatNodeTarget(nodeUrl, socketPath)} (${nodeUrlSource})`);

  const userHash = existing?.userHash && existing.userHash.length > 0 ? existing.userHash : "local";
  print(`[2/${STEPS}] pinning ${UNIQUE_SCHEMAS.length} brain schemas to exact names`);
  const config = syncOwnedModel({
    configVersion: CONFIG_VERSION, nodeUrl, userHash, schemaHashes: {},
  }, existing);
  print(`[3/${STEPS}] writing config at ${configPath}`);
  writeConfig(config, configPath, priorConfig);
  const consent = await establishConsentInline({
    nodeUrl, userHash, print, verbose: opts.verbose,
    nonInteractiveGrant: opts.grantConsent, ...opts.consent,
  });
  // Start the index and return. LastSeek builds in the background. A missing
  // binary is one line. Any other LastSeek failure is one line that names
  // `brain index`. Init does not wait for the build.
  try {
    const indexed = requestLastSeekIndex({ cfg: config });
    if (indexed.kind === "missing") {
      print(LASTSEEK_NOT_INSTALLED_LINE);
    } else if (indexed.kind === "error") {
      print(`LastSeek index did not start (${indexed.detail}). Run \`${BRAIN_INDEX_COMMAND}\` to retry.`);
    } else {
      print(`LastSeek index: ${indexed.state}.`);
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    print(`LastSeek index did not start (${message}). Run \`${BRAIN_INDEX_COMMAND}\` to retry.`);
  }
  printNextSteps(print, { nodeUrl, socketPath, configPath, consent, reinitialized: existing !== null });
  return { config, bootstrapped: false, consent };
}

export function formatNodeTarget(nodeUrl: string, socketPath?: string): string {
  if (!isLoopbackNodeUrl(nodeUrl)) return nodeUrl;
  // Socket-first: never advertise the retired TCP control plane to users.
  return socketPath === undefined ? nodeUrl : `unix:${socketPath}`;
}

/**
 * Print the post-init "you're ready — here's your first record" nudge.
 *
 * Exported so tests can assert the exact guidance without re-running a full
 * init. Lines are emitted on init's `print` sink (stderr-class human output),
 * never on the machine-parsed result, so scripts/CI that consume stdout are
 * unaffected. Re-running init against an already-configured node prints a
 * shorter variant instead of the full first-record walkthrough.
 */
export function printNextSteps(
  print: (line: string) => void,
  ctx: {
    nodeUrl: string;
    /** The socket the SDK found, when there is one. */
    socketPath?: string | undefined;
    configPath: string;
    consent: EstablishConsentResult;
    reinitialized: boolean;
  },
): void {
  // Already-configured re-run: keep it terse — the full walkthrough is noise.
  if (ctx.reinitialized) {
    print(``);
    print(
      `Already initialized on ${formatNodeTarget(ctx.nodeUrl, ctx.socketPath)} (config: ${ctx.configPath}) — try \`brain ask "<question>"\` to find a record, or \`brain list\` for a sample of what's there.`,
    );
    return;
  }

  print(``);
  print(`You're ready. Next steps:`);
  print(`  1. Create your first record:  brain design new my-first-idea --title "My first idea" --body "what this idea is"`);
  print(`        (also: concept/preference/reference/agent/project/spike/sop new, or pipe markdown to \`brain put <slug>\`)`);
  print(`  2. See a sample of what's there: brain list   (a sample, not a full census — use \`brain search\`/\`brain ask\` to find a specific record)`);
  print(`  3. Find it again:              brain search "<term>"   ·   brain ask "<question>"`);
  print(`  4. If something looks wrong:   brain doctor`);
  print(`  5. Connect it to your AI agent: brain mcp install`);
  print(`        (one shot — gives your agent the brain_* tools by registering brain with Claude Code AND appends the usage instructions to ./CLAUDE.md so it actually uses the brain; \`brain-mcp\` is already on your PATH from the global \`bun add -g\` install — from a contributor source checkout, run \`bun link\` first)`);
  print(`        → then \`brain doctor --mcp\` to confirm the agent surface boots and serves the brain_* tools. (Doing it by hand instead? \`claude mcp add brain brain-mcp\` then \`brain mcp instructions >> CLAUDE.md\`.)`);
  print(`  Data lives on the node at ${formatNodeTarget(ctx.nodeUrl, ctx.socketPath)} (config: ${ctx.configPath}).`);

  // Remote approval is performed by the target node owner.
  if (ctx.consent.state === "skipped" && ctx.consent.reason === "non_tty") {
    print("  Remote writes require approval from the target node owner before retrying.");
  }

}



export function resolveNodeUrl(
  opts: Pick<InitOptions, "nodeUrl">,
  existing: Config | null,
): string {
  return opts.nodeUrl ?? existing?.nodeUrl ?? DEFAULT_NODE_URL;
}



