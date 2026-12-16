// Merge bounded reads of marked fields from the finite set of record kinds. No unkeyed read.
// Every list is newest first (updated_at), then by slug, then by record type.
import { BrainError, type NodeClient } from "./client.ts";
import type { Config } from "./config.ts";
import { keyPage, keyPages, type KeyPageRequest, type NamedPage, type ViaField } from "./multi-key.ts";
import { RECORD_TYPES, isRecordType, type RecordType } from "./schemas.ts";

type Scope = { type?: RecordType; status?: string; design?: string; updatedSinceMs?: number };
export type NamedCard = { type: RecordType; slug: string; title: string; status: string; updated_at: string };
type Anchor = { context: string; ms: number; slug: string; type: RecordType };

function contextOf(scope: Scope): string {
  return JSON.stringify([scope.type ?? null, scope.status ?? null, scope.design ?? null, scope.updatedSinceMs ?? null]);
}

function anchorOf(cursor: string | undefined, context: string): Anchor | null {
  if (!cursor || cursor === "__head__") return null;
  try {
    if (!cursor.startsWith("mk2.") || cursor.length > 4096) throw new Error("invalid cursor");
    const value = JSON.parse(Buffer.from(cursor.slice(4), "base64url").toString("utf8")) as Anchor;
    if (value.context !== context || !isRecordType(value.type) || !Number.isSafeInteger(value.ms) || !/^[a-z0-9][a-z0-9_-]*$/.test(value.slug)) throw new Error("cursor scope differs");
    isoTime(value.ms);
    return value;
  } catch {
    throw new BrainError({ code: "invalid_page", message: "The page cursor does not match this named-key list." });
  }
}

/** The text of a time as LastDB reads it: RFC 3339, whole milliseconds, UTC. */
function isoTime(millis: number): string {
  const date = new Date(millis);
  if (!Number.isSafeInteger(millis) || Number.isNaN(date.getTime())) {
    throw new BrainError({ code: "invalid_time", message: "The list time needs integer UTC milliseconds." });
  }
  return date.toISOString();
}

export async function namedRecordPage(
  node: NodeClient, cfg: Pick<Config, "schemaHashes">, scope: Scope,
  limit = 20, cursor?: string,
): Promise<{ items: NamedCard[]; next_page?: string; has_more: boolean }> {
  if (!Number.isInteger(limit) || limit < 1 || limit > 500) {
    throw new BrainError({ code: "invalid_list_scope", message: "The page limit is 1 to 500." });
  }
  const requests = streamRequests(cfg, scope, cursor, limit);
  const pages = await keyPages(node, requests);
  await topUpAfterAnchor(node, requests, pages, anchorOf(cursor, contextOf(scope)), limit, scope.type ? [scope.type] : [...RECORD_TYPES]);
  return assembleNamedPage(scope, cursor, limit, pages);
}

/**
 * A read starts at the anchor's own millisecond, and records of that millisecond
 * that were already listed come first. When several records share the millisecond,
 * they use up the read window and the page would hold fewer than `limit` records.
 * Read on from the stream's cursor until `limit` records follow the anchor.
 */
async function topUpAfterAnchor(
  node: NodeClient, requests: KeyPageRequest[], pages: NamedPage[], anchor: Anchor | null, limit: number, types: RecordType[],
): Promise<void> {
  if (!anchor) return;
  for (let index = 0; index < pages.length; index += 1) {
    for (let round = 0; round < 100; round += 1) {
      const page = pages[index]!;
      const fresh = page.results.filter((row) => {
        const ms = rowMillis(row.fields.updated_at);
        return after({ ms, slug: row.key.hash!, type: types[index]! }, anchor);
      }).length;
      if (fresh >= limit || !page.has_more || page.next_cursor === undefined) break;
      const next = await keyPage(node, { ...requests[index]!, cursor: page.next_cursor });
      pages[index] = { results: [...page.results, ...next.results], has_more: next.has_more,
        ...(next.next_cursor !== undefined ? { next_cursor: next.next_cursor } : {}) };
    }
  }
}

function streamRequests(
  cfg: Pick<Config, "schemaHashes">, scope: Scope, cursor: string | undefined, limit: number,
): KeyPageRequest[] {
  const anchor = anchorOf(cursor, contextOf(scope));
  const types = scope.type ? [scope.type] : [...RECORD_TYPES];
  // Newest first: `start` is the larger time and is included. `end` is the
  // smaller time and is not, so one millisecond below keeps the oldest wanted.
  const start = anchor ? [isoTime(anchor.ms)] : undefined;
  const end = scope.updatedSinceMs === undefined ? undefined : [isoTime(scope.updatedSinceMs - 1)];
  const hash = scope.design ?? scope.status;
  const field: ViaField = scope.design !== undefined ? "design_slug" : scope.status !== undefined ? "status" : "updated_at";
  return types.map((type) => ({
    schema: cfg.schemaHashes[type]!,
    field,
    ...(hash !== undefined ? { hash } : {}),
    ...(start ? { start } : {}),
    ...(end ? { end } : {}),
    fields: ["slug", "title", "status", "updated_at"],
    limit: limit + 2,
  }));
}

function rowMillis(value: unknown): number {
  const ms = typeof value === "string" ? Date.parse(value) : Number.NaN;
  if (!Number.isFinite(ms)) {
    throw new BrainError({ code: "named_record_identity", message: "A listed record has no valid updated_at time." });
  }
  return ms;
}

function after(row: { ms: number; slug: string; type: RecordType }, anchor: Anchor): boolean {
  if (row.ms !== anchor.ms) return row.ms < anchor.ms;
  if (row.slug !== anchor.slug) return row.slug > anchor.slug;
  return row.type > anchor.type;
}

function assembleNamedPage(
  scope: Scope,
  cursor: string | undefined,
  limit: number,
  pages: Awaited<ReturnType<typeof keyPages>>,
): { items: NamedCard[]; next_page?: string; has_more: boolean } {
  const context = contextOf(scope);
  const anchor = anchorOf(cursor, context);
  const types = scope.type ? [scope.type] : [...RECORD_TYPES];
  const streams = pages.map((page, index) => {
    const type = types[index]!;
    const rows = page.results.map((row) => {
      if (row.fields.slug !== row.key.hash) throw new BrainError({ code: "named_record_identity", message: "The marked-field entry differs from its primary record." });
      return { ms: rowMillis(row.fields.updated_at), slug: row.key.hash!, type, card: { type, slug: row.key.hash!, title: String(row.fields.title ?? ""),
        status: String(row.fields.status ?? ""), updated_at: String(row.fields.updated_at ?? "") } };
    }).filter((row) => !anchor || after(row, anchor));
    return { rows, more: page.has_more };
  });
  const ordered = streams.flatMap((stream) => stream.rows).sort((a, b) =>
    a.ms !== b.ms ? b.ms - a.ms : a.slug !== b.slug ? (a.slug < b.slug ? -1 : 1) : a.type < b.type ? -1 : a.type > b.type ? 1 : 0);
  const selected = ordered.slice(0, limit);
  const has_more = ordered.length > selected.length || streams.some((stream) => stream.more);
  const last = selected.at(-1);
  if (has_more && !last) throw new BrainError({ code: "named_record_cursor_stalled", message: "The named-key list did not advance." });
  const next_page = has_more && last ? "mk2." + Buffer.from(JSON.stringify({ context, ms: last.ms, slug: last.slug, type: last.type })).toString("base64url") : undefined;
  return { items: selected.map((row) => row.card), has_more, ...(next_page ? { next_page } : {}) };
}

/**
 * Full named-key chains for many scopes. Each round sends every scope's next
 * page in one `/app/v6/read`. The card order of each chain matches `namedCards`.
 */
export async function namedCardChains(
  node: NodeClient,
  cfg: Pick<Config, "schemaHashes">,
  scopes: readonly Scope[],
  pageLimit = 500,
): Promise<NamedCard[][]> {
  const states = scopes.map((scope) => ({
    scope,
    items: [] as NamedCard[],
    cursor: undefined as string | undefined,
    done: false,
  }));
  for (let round = 0; round < 1000 && states.some((state) => !state.done); round += 1) {
    const active = states.filter((state) => !state.done);
    const requests: KeyPageRequest[] = [];
    const slices: Array<{ state: (typeof states)[number]; count: number }> = [];
    for (const state of active) {
      const part = streamRequests(cfg, state.scope, state.cursor, pageLimit);
      requests.push(...part);
      slices.push({ state, count: part.length });
    }
    const pages = await keyPages(node, requests);
    let offset = 0;
    for (const slice of slices) {
      const page = assembleNamedPage(
        slice.state.scope, slice.state.cursor, pageLimit, pages.slice(offset, offset + slice.count),
      );
      offset += slice.count;
      slice.state.items.push(...page.items);
      if (!page.has_more) {
        slice.state.done = true;
        continue;
      }
      if (!page.next_page || slice.state.cursor === page.next_page) {
        throw new BrainError({ code: "named_record_cursor_stalled", message: "The named-key list did not advance." });
      }
      slice.state.cursor = page.next_page;
    }
  }
  if (states.some((state) => !state.done)) {
    throw new BrainError({ code: "named_record_read_limit", message: "The named-key list exceeded its page limit." });
  }
  return states.map((state) => state.items);
}

/**
 * One chain per hash, in the same order. A hash that is not a named scope is
 * null so the caller can read its stored pages. Named scopes share each page
 * wave in one `/app/v6/read`.
 */
export async function namedChainsForHashes(
  node: NodeClient,
  cfg: Pick<Config, "schemaHashes">,
  hashes: readonly string[],
): Promise<Array<NamedCard[] | null>> {
  const scopes: Scope[] = [];
  const indexes: number[] = [];
  hashes.forEach((hash, index) => {
    const scope = namedScope(hash);
    if (!scope) return;
    scopes.push(scope);
    indexes.push(index);
  });
  const out: Array<NamedCard[] | null> = hashes.map(() => null);
  if (scopes.length === 0) return out;
  const chains = await namedCardChains(node, cfg, scopes);
  chains.forEach((cards, index) => {
    out[indexes[index]!] = cards;
  });
  return out;
}

export function namedScope(hash: string): Scope | null {
  if (hash === "all") return {};
  if (isRecordType(hash)) return { type: hash };
  if (hash.startsWith("child#")) return { type: "task", design: hash.slice(6) };
  const split = hash.indexOf("#");
  const type = hash.slice(0, split);
  return split > 0 && isRecordType(type) ? { type, status: hash.slice(split + 1) } : null;
}

export async function namedCards(
  node: NodeClient, cfg: Pick<Config, "schemaHashes">, hash: string, firstPage = false,
): Promise<NamedCard[] | null> {
  const scope = namedScope(hash);
  if (!scope) return null;
  const out: NamedCard[] = [];
  let cursor: string | undefined;
  for (let pageNumber = 0; pageNumber < 1000; pageNumber += 1) {
    const page = await namedRecordPage(node, cfg, scope, firstPage ? 20 : 500, cursor);
    out.push(...page.items);
    if (firstPage || !page.has_more) return out;
    if (!page.next_page || cursor === page.next_page) throw new BrainError({ code: "named_record_cursor_stalled", message: "The named-key list did not advance." });
    cursor = page.next_page;
  }
  throw new BrainError({ code: "named_record_read_limit", message: "The named-key list exceeded its page limit." });
}
