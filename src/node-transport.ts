// The ONE module where brain talks to the node socket.
//
// Brain never builds a socket or home path. The SDK resolves it (`resolveSocketPath`):
// LASTDB_SOCKET_PATH (the launcher sets it to the app socket), else `owner.sock` in
// LASTDB_HOME, else `owner.sock` in `~/.lastdb`.
//
// Every node call goes through a generated `LastDbClient` method. The SDK checks the
// request and the reply against the contract, retries a retryable refusal, and splits a
// list over its limit. This module adds only what brain needs around each call: a deadline
// that grows with the body size, slow-call accounting, and the verbose lines.
//
// The bytes move through the SDK's `send`. That call rejects on its own timer. Bun does
// not emit `error` when a unix-socket request is destroyed on timeout, so the timer is
// what settles the promise and lets a timed-out read return.
//
// `brain raw` is the one passthrough: it moves the bytes of one request with the SDK's
// `send` and prints the reply as the node sent it.
import { existsSync } from "node:fs";

import {
  LastDbClient,
  resolveSocketPath,
  send,
  TransportError,
  type CallOptions,
  type Reply,
} from "@lastdb/app-sdk";

import { writeTimeoutMs, type Verbose } from "./client.ts";
import { beginFetch, endFetch } from "./slow-call.ts";

/** The SDK found no socket for a node. */
export class NodeSocketMissingError extends TransportError {
  constructor(message: string) {
    super(message);
    this.name = "NodeSocketMissingError";
  }
}

/**
 * The path of the socket the SDK resolves right now.
 * Throws NodeSocketMissingError when no socket exists there.
 */
export function discoverSocketPath(): string {
  const socketPath = resolveSocketPath();
  if (!existsSync(socketPath)) {
    throw new NodeSocketMissingError(
      `no LastDB socket at ${socketPath}; set LASTDB_SOCKET_PATH or LASTDB_HOME`,
    );
  }
  return socketPath;
}

/** The socket path for a message, or undefined when the SDK finds none. Never throws. */
export function discoveredSocketPathOrUndefined(): string | undefined {
  try {
    return discoverSocketPath();
  } catch {
    return undefined;
  }
}

/** The generated client brain uses. `X-LastDB-Client: brain` labels every request. */
export function brainSdkClient(appId: string): LastDbClient {
  return new LastDbClient({ appId, clientName: "brain" });
}

/**
 * Run one generated-client call with a deadline scaled to `bodyBytes`, the verbose lines and
 * slow-call accounting. A missing socket throws NodeSocketMissingError before the call.
 */
export async function nodeCall<T>(
  label: string,
  bodyBytes: number,
  verbose: Verbose | undefined,
  call: (options: CallOptions) => Promise<T>,
): Promise<T> {
  const socketPath = discoverSocketPath();
  const timeoutMs = writeTimeoutMs(bodyBytes);
  verbose?.(`→ NODE ${label} [unix:${socketPath}]` + (bodyBytes > 0 ? ` bodyBytes=${bodyBytes}` : ""));
  const slowCallStart = beginFetch();
  try {
    const reply = await call({ timeoutMs });
    verbose?.(`← NODE ${label} [unix:${socketPath}] ok`);
    return reply;
  } finally {
    endFetch(slowCallStart, label);
  }
}

/** The JSON byte length of a request body, for the deadline. */
export function jsonBytes(body: unknown): number {
  return Buffer.byteLength(JSON.stringify(body), "utf8");
}

/**
 * One raw request for `brain raw`: the SDK's byte transport, the reply untouched.
 * It names the app as the generated client does; the app socket refuses a request without it.
 */
export async function rawNodeRequest(
  method: "GET" | "POST",
  path: string,
  body: string | undefined,
  verbose: Verbose | undefined,
  appId: string,
): Promise<Reply> {
  const bytes = body === undefined ? undefined : Buffer.from(body, "utf8");
  return nodeCall(`${method} ${pathOnly(path)}`, bytes?.byteLength ?? 0, verbose, (options) =>
    send(discoverSocketPath(), method, path, { "X-LastDB-App": appId, "X-LastDB-Client": "brain" }, bytes, options.timeoutMs ?? writeTimeoutMs(0)),
  );
}

// The request path without its `?query`/`#fragment`, for slow-call labels.
function pathOnly(path: string): string {
  const end = path.search(/[?#]/);
  return end === -1 ? path : path.slice(0, end);
}

export function parseJsonSafe(text: string): unknown {
  if (text.length === 0) return null;
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}
