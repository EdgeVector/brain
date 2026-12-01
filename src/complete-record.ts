import type { WriteItem } from "@lastdb/app-sdk";

import type { BatchMutationOp, NodeClient } from "./client.ts";

type Fields = Record<string, unknown>;
export type RecordCoordinate = { hash: string; range: string | null };
export type RecordPreimage = {
  key: RecordCoordinate;
  fields: Fields;
  revision: string;
};

export function coordinateId(schema: string, hash: string, range?: string | null): string {
  return JSON.stringify([schema, hash, range ?? null]);
}

export async function readCompleteRecord(node: NodeClient, schema: string, hash: string): Promise<RecordPreimage | null> {
  if (!node.queryByKey) throw new Error("LastDB did not confirm the complete record read.");
  const row = await node.queryByKey({ schemaHash: schema, fields: [], keyHash: hash, file: true });
  if (!row) return null;
  if (row.key.hash !== hash || row.key.range !== null || !row.revision) {
    throw new Error("LastDB returned an invalid complete record.");
  }
  return {
    key: { hash: row.key.hash, range: row.key.range },
    fields: row.fields,
    revision: row.revision,
  };
}

export function expectationMatches(op: BatchMutationOp, current: RecordPreimage | undefined): boolean {
  if (op.mutationType === "create" && current && !op.replaceIfPresent) return false;
  if (op.mutationType === "update" && !current) return false;
  if (op.expected?.type === "absent") return current?.fields[op.expected.field] == null;
  if (op.expected?.type === "value") return current?.fields[op.expected.field] === op.expected.value;
  return true;
}

export function toAppMutation(
  op: BatchMutationOp,
  schemaName: string,
  current: RecordPreimage | undefined,
): WriteItem | null {
  const deleting = op.mutationType === "delete";
  if (deleting && !current) return null;
  const key = { hash: op.keyHash, range: op.keyRange ? op.keyRange : null };
  if (deleting) {
    if (!current?.revision) throw new Error("LastDB delete needs the record revision.");
    return { op: "delete", schema: schemaName, key, revision: current.revision };
  }
  const fields = { ...current?.fields, ...op.fields } as WriteItem extends { record: infer R } ? R : never;
  const link = op.file
    ? {
        path: op.file.path,
        ...(op.file.name !== undefined ? { name: op.file.name } : {}),
        ...(op.file.media_type !== undefined ? { media_type: op.file.media_type } : {}),
      }
    : undefined;
  const record = fields;
  if (current) {
    if (!current.revision) throw new Error("LastDB replace needs the record revision.");
    return {
      op: "replace",
      schema: schemaName,
      key,
      revision: current.revision,
      record,
      ...(link ? { file: link } : {}),
    };
  }
  return {
    op: "create",
    schema: schemaName,
    key,
    record,
    ...(link ? { file: link } : {}),
  };
}
