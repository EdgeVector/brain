// The ONE module where brain talks to the node socket.
//
// Brain never builds a socket or home path. The SDK picks the socket from
// LASTDB_SOCKET_PATH (the launcher sets it to the app socket), then
// FOLDDB_SOCKET_PATH, then the node home (LASTDB_HOME, else the default home).
//
// What the SDK does not cover for brain, and so lives here:
//   1. The socket path itself. The SDK has no function that returns it; `connect` with the
//      version check off answers with a client whose `target` names it (`unix:<path>`).
//   2. `brain raw`: a request with any method and the response headers (`rawNodeRequest`).
//      The SDK transport sends GET and POST and returns no headers.
//   3. A deadline that grows with the body size, slow-call accounting and verbose lines around
//      each SDK request (`sdkNodeTransport`). The request itself is `fetch` on the socket the
//      SDK finds, with an abort deadline. The SDK's `node:http` transport does not settle when
//      Bun destroys a unix-socket request on timeout (`error` is not emitted), so a read that
//      passes the deadline keeps the process alive until something else kills it.
// Everything else goes through the SDK client's `read` and `write`.
import { connect, TransportError, type Transport } from "@lastdb/app-sdk";

import {
  connectionError,
  isTimeoutError,
  timeoutError,
  writeTimeoutMs,
  BrainError,
  type ConnectionErrorContext,
  type Verbose,
} from "./client.ts";
import { beginFetch, endFetch } from "./slow-call.ts";


/** The SDK found no socket for a node. The message is the SDK's own. */
export class NodeSocketMissingError extends TransportError {
  constructor(message: string) {
    super(message, "connect");
    this.name = "NodeSocketMissingError";
  }
}

const UNIX_TARGET_PREFIX = "unix:";

/**
 * The path of the socket the SDK finds right now.
 * Throws NodeSocketMissingError when no socket exists there.
 */
export async function discoverSocketPath(): Promise<string> {
  let target: string;
  try {
    target = (await connect({ appId: "brain", requireApiVersion: 0 })).target;
  } catch (err) {
    if (err instanceof TransportError) throw new NodeSocketMissingError(err.message);
    throw err;
  }
  return target.startsWith(UNIX_TARGET_PREFIX) ? target.slice(UNIX_TARGET_PREFIX.length) : target;
}

/** The socket path for a message, or undefined when the SDK finds none. Never throws. */
export async function discoveredSocketPathOrUndefined(): Promise<string | undefined> {
  try {
    return await discoverSocketPath();
  } catch {
    return undefined;
  }
}

/**
 * The SDK client's transport. Each request goes to the socket the SDK finds, with a deadline
 * scaled to the body size and brain's error mapping. The bytes are `fetch` with an abort
 * deadline, not the SDK's `node:http` socket client.
 */
export function sdkNodeTransport(
  baseUrl: string,
  defaultHeaders: Record<string, string>,
  verbose: Verbose | undefined,
): Transport {
  return {
    target: baseUrl,
    async send(method, path, options = {}) {
      const bodyStr = options.body === undefined ? undefined : JSON.stringify(options.body);
      const bodyBytes = bodyStr === undefined ? 0 : Buffer.byteLength(bodyStr);
      // The SDK may pass its own timeoutMs. Brain's body-scaled deadline is the one that
      // matches writes and the BRAIN_HTTP_TIMEOUT_MS override.
      const timeoutMs = writeTimeoutMs(bodyBytes);
      const headers: Record<string, string> = { accept: "application/json", ...defaultHeaders, ...(options.headers ?? {}) };
      if (bodyStr !== undefined && !Object.keys(headers).some((name) => name.toLowerCase() === "content-type")) {
        headers["content-type"] = "application/json";
      }
      if (!Object.keys(headers).some((name) => name.toLowerCase() === "x-lastdb-request-id")) {
        headers["x-lastdb-request-id"] = crypto.randomUUID();
      }
      verbose?.(`→ NODE ${method} ${path}` + (bodyStr !== undefined ? ` bodyBytes=${bodyBytes}` : ""));
      const slowCallStart = beginFetch();
      try {
        const result = await boundedNodeFetch({
          baseUrl,
          path,
          method,
          body: bodyStr,
          verbose,
          headers,
          timeoutMs,
        });
        verbose?.(`← NODE ${method} ${path} status=${result.status}`);
        const retryAfter = retryAfterSeconds(result.headers);
        return {
          status: result.status,
          ...(retryAfter === undefined ? {} : { retryAfter }),
          body: decodeTransportBody(result.status, result.text, `${baseUrl}${path}`),
        };
      } catch (err) {
        if (err instanceof BoundedFetchFailure) {
          if (err.timeout) throw timeoutError(path, method, timeoutMs, err.cause);
          throw connectionError(baseUrl, err.cause, err.failureCtx);
        }
        throw err;
      } finally {
        endFetch(slowCallStart, `${method} ${pathOnly(path)}`);
      }
    },
  };
}

function retryAfterSeconds(headers: Headers): number | undefined {
  const raw = headers.get("retry-after");
  if (raw == null || !/^\d+$/.test(raw.trim())) return undefined;
  const seconds = Number(raw.trim());
  return Number.isSafeInteger(seconds) ? seconds : undefined;
}

// Same non-JSON rule as the SDK transport: a 2xx body that is not JSON is a protocol
// failure; any other status keeps the text so the caller can map the error.
function decodeTransportBody(status: number, text: string, target: string): unknown {
  if (text.length === 0) return null;
  try {
    return JSON.parse(text);
  } catch {
    if (status >= 200 && status < 300) {
      throw new TransportError(
        `non-JSON response (${status}) from ${target}: ${text.slice(0, 200)}`,
        "protocol",
      );
    }
    return text;
  }
}

export async function callNodeRaw(
  baseUrl: string,
  path: string,
  method: string,
  body: unknown,
  verbose: Verbose,
  extraHeaders?: Record<string, string>,
): Promise<BoundedResponse> {
  return verboseFetch({
    baseUrl,
    path,
    method,
    body,
    verbose,
    // X-LastDB-Client is a best-effort ops label for Mini request telemetry
    // (not a security boundary).
    headers: {
      "X-LastDB-Client": "brain",
      ...(extraHeaders ?? {}),
    },
  });
}

// The result of a bounded request: the response headers, plus a `readBody`
// closure that drains the body UNDER THE SAME DEADLINE as the fetch. The node
// returns headers as soon as it accepts the request, then can stall for the
// whole cold-schema-init window while streaming the body; a plain
// `await res.text()` after the fetch is NOT covered by the fetch's own abort,
// so that stall used to hang the CLI unbounded. One abort signal governs
// both halves, and the timer is cleared the instant the body is fully read.
type ReadBody = {
  (opts: { asText: true }): Promise<string>;
  (opts?: { asText?: false }): Promise<unknown>;
};

type BoundedResponse = {
  res: Response;
  readBody: ReadBody;
};

// The request path without its `?query`/`#fragment`, for slow-call labels.
function pathOnly(path: string): string {
  const end = path.search(/[?#]/);
  return end === -1 ? path : path.slice(0, end);
}

type BoundedFetchFailureContext = ConnectionErrorContext;

class BoundedFetchFailure extends Error {
  override readonly cause: unknown;
  readonly failureCtx: BoundedFetchFailureContext;
  readonly timeout: boolean;

  constructor(cause: unknown, failureCtx: BoundedFetchFailureContext) {
    super(cause instanceof Error ? cause.message : String(cause));
    this.name = "BoundedFetchFailure";
    this.cause = cause;
    this.failureCtx = failureCtx;
    this.timeout = isTimeoutError(cause);
  }
}

type BoundedFetchResult = {
  status: number;
  headers: Headers;
  text: string;
  failureCtx: BoundedFetchFailureContext;
};

async function boundedNodeFetch(opts: {
  baseUrl: string;
  path: string;
  method: string;
  body?: string;
  verbose?: Verbose;
  headers: Record<string, string>;
  timeoutMs: number;
}): Promise<BoundedFetchResult> {
  const headers = { ...opts.headers };
  const bodyBytes = Buffer.byteLength(opts.body ?? "");
  const failureCtx: BoundedFetchFailureContext = {};
  // The SDK finds the socket. No socket there is a node that is not running.
  let socketPath: string;
  try {
    socketPath = await discoverSocketPath();
  } catch (err) {
    failureCtx.socketCause = err;
    failureCtx.phase = "fetch";
    throw new BoundedFetchFailure(err, failureCtx);
  }
  failureCtx.socketPath = socketPath;
  opts.verbose?.(
    `→ NODE ${opts.method} ${opts.path} [unix:${socketPath}]` +
      (opts.body !== undefined ? ` bodyBytes=${bodyBytes}` : ""),
  );

  // One controller for the whole request lifecycle (headers + body). This core
  // reads the body before returning, so the timer is always cleared in this
  // function even when a wrapper never asks to parse the response.
  const controller = new AbortController();
  const timer = setTimeout(() => {
    controller.abort(new DOMException("deadline exceeded", "TimeoutError"));
  }, opts.timeoutMs);

  const attempt = async (): Promise<Response> => {
    const url = `http://localhost${opts.path}`;
    const transport = `unix:${socketPath}`;
    opts.verbose?.(
      `→ NODE ${opts.method} ${url} [${transport}]` +
        (opts.body !== undefined ? ` bodyBytes=${bodyBytes}` : ""),
    );
    const init: RequestInit & { unix?: string } = {
      method: opts.method,
      headers,
      body: opts.body,
      signal: controller.signal,
      unix: socketPath,
    };
    const r = await fetch(url, init);
    opts.verbose?.(`← NODE ${opts.method} ${url} [${transport}] status=${r.status}`);
    return r;
  };

  let res: Response;
  // Slow-call accounting covers the same span as the deadline: send through
  // body fully read, failures included — a timed-out fetch still spent the
  // wall clock it is charged for.
  const slowCallStart = beginFetch();
  try {
    try {
      res = await attempt();
    } catch (socketErr) {
      failureCtx.socketCause = socketErr;
      failureCtx.phase = "fetch";
      throw socketErr;
    }
    try {
      const text = await res.text();
      return { status: res.status, headers: res.headers, text, failureCtx };
    } catch (err) {
      failureCtx.socketCause = err;
      failureCtx.phase = "body";
      throw err;
    }
  } catch (err) {
    throw new BoundedFetchFailure(err, failureCtx);
  } finally {
    clearTimeout(timer);
    endFetch(slowCallStart, `${opts.method} ${pathOnly(opts.path)}`);
  }
}

// Shared inner fetch for the node client. Same shape and intent as the
// per-flag helpers in PRs #87/#88/#89/#97.
async function verboseFetch(opts: {
  baseUrl: string;
  path: string;
  method: string;
  body: unknown;
  verbose: Verbose;
  headers: Record<string, string>;
  timeoutMs?: number;
}): Promise<BoundedResponse> {
  const headers = { ...opts.headers };
  if (opts.body !== undefined) headers["Content-Type"] = "application/json";
  const bodyStr =
    opts.body === undefined
      ? undefined
      : typeof opts.body === "string"
        ? opts.body
        : JSON.stringify(opts.body);
  // Scale the deadline by body size for writes: a bodyless request (GET/read)
  // has 0 bytes → exactly DEFAULT_TIMEOUT_MS (reads stay snappy), while a large
  // write body grows the deadline so it isn't capped by the small-record flat
  // 30s. An explicit per-call `timeoutMs` or BRAIN_HTTP_TIMEOUT_MS still wins.
  const timeoutMs = opts.timeoutMs ?? writeTimeoutMs(Buffer.byteLength(bodyStr ?? ""));
  let result: BoundedFetchResult;
  try {
    result = await boundedNodeFetch({
      baseUrl: opts.baseUrl,
      path: opts.path,
      method: opts.method,
      body: bodyStr,
      verbose: opts.verbose,
      headers,
      timeoutMs,
    });
  } catch (err) {
    if (err instanceof BoundedFetchFailure) {
      if (err.timeout) {
        throw timeoutError(opts.path, opts.method, timeoutMs, err.cause);
      }
      throw connectionError(opts.baseUrl, err.cause, err.failureCtx);
    }
    throw err;
  }

  const readBody = (async (readOpts?: { asText?: boolean }): Promise<unknown> => {
    try {
      if (readOpts?.asText) return result.text;
      return parseBody(result.text);
    } catch (err) {
      throw new BrainError({
        code: "response_parse_failed",
        message: `Failed to parse ${opts.method} ${opts.path} response body: ${err instanceof Error ? err.message : String(err)}.`,
        cause: err,
      });
    }
  }) as ReadBody;

  return { res: new Response(null, { status: result.status, headers: result.headers }), readBody };
}

export function parseJsonSafe(text: string): unknown {
  if (text.length === 0) return null;
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

// Parse an already-read response body: JSON when it parses, the raw text
// otherwise, null when empty. (The body read itself is deadline-bounded in
// `verboseFetch`; this is the pure parse step.)
function parseBody(text: string): unknown {
  if (text.length === 0) return null;
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

