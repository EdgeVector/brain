// `brain raw <method> <path> [body]` — passthrough to the LastDB node over
// the SDK's socket. GET or POST; the path must start with `/api/v2/` or `/app/v6/`
// (app read/write). The body must be the route's contract request.
//
// Body sources:
//   omitted | "-"   → read raw bytes from stdin
//   <string>        → treated as the literal request body (must be valid
//                     JSON if you want the server to parse it as JSON)

import {
  newReadClientFromCfg,
  BrainError,
  type RawResponse,
  type Verbose,
} from "../client.ts";
import type { Config } from "../config.ts";
import { resolvePrintSinks } from "../format.ts";

// The LastDB contract has GET and POST routes only.
export const RAW_METHODS = ["GET", "POST"] as const;
export type RawMethod = (typeof RAW_METHODS)[number];

export type RawOptions = {
  cfg: Config;
  method: string;
  path: string;
  body?: string;
  readStdin?: () => Promise<string>;
  verbose?: Verbose;
  print?: (line: string) => void;
  printErr?: (line: string) => void;
};

export async function rawCmd(opts: RawOptions): Promise<number> {
  const { print, printErr } = resolvePrintSinks(opts);
  const method = normalizeMethod(opts.method);
  assertNodePath(opts.path);
  const body = await resolveBody(opts.body, opts.readStdin);

  const node = newReadClientFromCfg(opts.cfg, opts.verbose);
  const res: RawResponse = await node.rawCall(method, opts.path, body);

  opts.verbose?.(`status=${res.status}`);
  if (opts.verbose) {
    res.headers.forEach((value, key) => {
      opts.verbose?.(`  ${key}: ${value}`);
    });
  }

  const sink = res.status >= 200 && res.status < 300 ? print : printErr;
  if (res.json !== undefined && res.json !== null && res.body.length > 0) {
    sink(JSON.stringify(res.json, null, 2));
  } else if (res.body.length > 0) {
    sink(res.body);
  }

  return res.status >= 200 && res.status < 300 ? 0 : 1;
}

export function normalizeMethod(raw: string): RawMethod {
  const upper = raw.toUpperCase();
  if (!(RAW_METHODS as readonly string[]).includes(upper)) {
    throw new BrainError({
      code: "invalid_raw_method",
      message: `Unsupported method "${raw}". Use one of: ${RAW_METHODS.join(", ")}.`,
    });
  }
  return upper as RawMethod;
}

export function assertNodePath(path: string): void {
  if (path.startsWith("/api/v2/") || path.startsWith("/app/v6/")) return;
  throw new BrainError({
    code: "invalid_raw_path",
    message: `Path "${path}" must start with /api/v2/ or /app/v6/.`,
  });
}

export async function resolveBody(
  arg: string | undefined,
  readStdin: (() => Promise<string>) | undefined,
): Promise<string | undefined> {
  if (arg === undefined || arg === "-") {
    if (!readStdin) return undefined;
    const text = await readStdin();
    return text.length > 0 ? text : undefined;
  }
  return arg;
}
