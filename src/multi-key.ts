// Marked fields belong to one record schema. Relationship records keep their own values.
// A field marked as an alternate key gives a read by that field. LastDB computes
// the entries from the record in the write's transaction; brain sends no key value.
import { aliasesFor } from "./canonical-vocabulary.ts";
import { BrainError, type BatchViaRead, type NodeClient, type QueryRow, type ViaRange } from "./client.ts";
import { RECORD_TYPES, UNIQUE_SCHEMAS, schemaConfigKeys, type RecordType, type SchemaDefinition } from "./schemas.ts";

export const MULTI_KEY_MODEL = "multi-key-v1" as const;

export function ownedSchemas() {
  return UNIQUE_SCHEMAS.map((entry) => {
    const schema = structuredClone(entry.schema.schema);
    if (schema.name === "BrainBodyFile" || schema.name === "BrainAttachmentFile") schema.file_required = true;
    if (RECORD_TYPES.includes(entry.key as RecordType)) {
      // updated_at: every record, newest first (the list of a type).
      // status, design_slug: the records with one value, newest first, then by slug.
      const byNewest = { alternate_key: { order_by: [{ field: "updated_at", order: "largest_first" as const }] } };
      schema.field_keys = { updated_at: { sorted: "largest_first" }, status: byNewest };
      if (entry.key === "task") schema.field_keys.design_slug = byNewest;
    }
    const rangeField = schema.key.range_field;
    schema.record_keys = {
      primary: schema.schema_type === "HashRange"
        ? { kind: "hash_range", range_type: (rangeField && schema.field_types[rangeField]) || "String" }
        : { kind: "hash" },
      alternates: {},
    };
    return { keys: schemaConfigKeys(entry), schema };
  });
}


// The marked definitions above name fields the way brain's code does. The node
// holds the canonical field names, so a read names the canonical field.
export function explicitKeyDeclaration(schema: SchemaDefinition) {
  const { key: _key, ...definition } = schema;
  return definition;
}

/** The fields a read can name: `updated_at` is sorted; `status` and `design_slug` are alternate keys. */
export type ViaField = "updated_at" | "status" | "design_slug";

function ownedDefinition(schema: string): SchemaDefinition | undefined {
  const suffix = schema.startsWith("brain/") ? schema.slice("brain/".length) : schema;
  return ownedSchemas().find((entry) => entry.schema.name === suffix)?.schema;
}

/** The canonical field name a read of this schema names in `via`. */
export function viaName(schema: string, field: ViaField): string {
  const definition = ownedDefinition(schema);
  if (!definition || !definition.field_keys || !Object.hasOwn(definition.field_keys, field)) {
    throw new BrainError({ code: "multi_key_read_failed", message: `The ${schema} schema has no marked field ${field}.` });
  }
  return aliasesFor(definition)[field]!;
}

export type NamedRow = QueryRow;
export type NamedPage = { results: NamedRow[]; has_more: boolean; next_cursor?: unknown };

function projectFields(fields: Record<string, unknown>, names: readonly string[]): Record<string, unknown> {
  if (names.length === 0) return fields;
  const out: Record<string, unknown> = {};
  for (const name of names) if (Object.hasOwn(fields, name)) out[name] = fields[name];
  return out;
}

/**
 * One page of a read by a marked field. `hash` is the field's value; the sorted
 * field (`updated_at`) takes none. `start` is included and `end` is not, in the
 * key's own order, as typed values for the `order_by` parts from the left.
 */
export type KeyPageRequest = {
  schema: string;
  field: ViaField;
  hash?: string;
  start?: string[];
  end?: string[];
  fields: readonly string[];
  limit?: number;
  cursor?: unknown;
};

function cursorText(cursor: unknown): string | undefined {
  return typeof cursor === "string" && cursor.length > 0 ? cursor : undefined;
}

function viaRange(req: KeyPageRequest): ViaRange {
  return {
    ...(req.hash !== undefined ? { hash: req.hash } : {}),
    ...(req.start && req.start.length > 0 ? { start: req.start } : {}),
    ...(req.end && req.end.length > 0 ? { end: req.end } : {}),
  };
}

function pageFromRows(
  req: KeyPageRequest,
  rows: QueryRow[],
  nextCursor: string | null,
): NamedPage {
  const results: NamedRow[] = [];
  for (const row of rows) {
    if (!row.key?.hash) {
      throw new BrainError({
        code: "multi_key_read_failed",
        message: `The ${req.schema}/${req.field} read did not return a valid page.`,
      });
    }
    results.push({ ...row, fields: projectFields(row.fields, req.fields) });
  }
  if (nextCursor === null) return { results, has_more: false };
  return { results, has_more: true, next_cursor: nextCursor };
}

async function keyPageVia(node: NodeClient, req: KeyPageRequest): Promise<NamedPage> {
  if (!node.readVia) {
    throw new BrainError({ code: "multi_key_read_failed", message: "The client cannot read a marked field." });
  }
  const cursor = cursorText(req.cursor);
  const page = await node.readVia({
    schemaHash: req.schema,
    via: viaName(req.schema, req.field),
    range: viaRange(req),
    limit: req.limit ?? 1000,
    ...(cursor ? { cursor } : {}),
  });
  return pageFromRows(req, page.rows, page.nextCursor);
}

/** One `/v1/read` for every page. A longer list is chunked at 64. */
export async function keyPages(
  node: NodeClient,
  requests: readonly KeyPageRequest[],
): Promise<NamedPage[]> {
  if (requests.length === 0) return [];
  if (!node.readBatch) {
    const out: NamedPage[] = [];
    for (const req of requests) out.push(await keyPageVia(node, req));
    return out;
  }
  const reads: BatchViaRead[] = requests.map((req) => {
    const cursor = cursorText(req.cursor);
    return {
      kind: "via",
      schemaHash: req.schema,
      via: viaName(req.schema, req.field),
      range: viaRange(req),
      fields: [],
      limit: req.limit ?? 1000,
      ...(cursor ? { cursor } : {}),
    };
  });
  const hits = await node.readBatch(reads);
  return hits.map((hit, index) => {
    if (hit.kind !== "range") {
      throw new BrainError({
        code: "record_read_incomplete",
        message: "LastDB returned an unexpected read of a marked field.",
      });
    }
    if (hit.error) throw hit.error;
    return pageFromRows(requests[index]!, hit.rows, hit.nextCursor);
  });
}

export async function keyPage(node: NodeClient, req: KeyPageRequest): Promise<NamedPage> {
  if (node.readBatch) return (await keyPages(node, [req]))[0]!;
  return keyPageVia(node, req);
}
