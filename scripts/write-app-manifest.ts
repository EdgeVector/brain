#!/usr/bin/env bun
// Export the app's actual canonical owned definitions for the source runner.
// This reads source definitions only. It never contacts a node or declares schemas.
import { LASTDB_APP_API_VERSION, type DatabasesSchema, type SchemaFieldValueType } from "@lastdb/app-sdk";
import type { FieldType } from "../src/schemas.ts";
import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { canonicalSchema } from "../src/canonical-vocabulary.ts";
import { explicitKeyDeclaration, ownedSchemas } from "../src/multi-key.ts";

const path = fileURLToPath(new URL("../lastdb-app.json", import.meta.url));
const packagePath = fileURLToPath(new URL("../package.json", import.meta.url));
const manifest = JSON.parse(readFileSync(path, "utf8"));
const pkg = JSON.parse(readFileSync(packagePath, "utf8"));
manifest.version = pkg.version;
manifest.app_api_version = LASTDB_APP_API_VERSION;
const schemaNames = ownedSchemas().map(({ schema }) => `brain/${schema.name}`);
manifest.access = { read: schemaNames, write: [...schemaNames], extensions: [] };

function fieldType(value: FieldType): SchemaFieldValueType {
  if (typeof value === "object") return { array: fieldType(value.Array) };
  return ({ String: "string", DateTime: "date_time", Any: "any" } as const)[value];
}

manifest.schemas = ownedSchemas().map(({ schema }): DatabasesSchema => {
  const source = explicitKeyDeclaration(canonicalSchema(schema));
  const primary = source.record_keys?.primary;
  if (!primary) throw new Error(`Missing primary key for ${source.name}`);
  return {
    name: source.name,
    descriptive_name: source.descriptive_name,
    purpose_statement: source.purpose_statement,
    record_keys: {
      primary: primary.kind === "hash" ? primary : { kind: "hash_range", range_type: fieldType(primary.range_type) },
    },
    file_required: source.file_required,
    fields: Object.fromEntries(source.fields.map((name) => {
      const type = source.field_types[name];
      if (!type) throw new Error(`${source.name} has an untyped field: ${name}`);
      return [name, {
        type: fieldType(type),
        key: source.field_keys?.[name],
        description: source.field_descriptions[name],
        classifications: source.field_classifications?.[name],
        version: source.field_versions?.[name],
      }];
    })),
  };
});
writeFileSync(path, JSON.stringify(manifest, null, 2) + "\n");
console.log(`Updated Brain source manifest with ${manifest.schemas.length} canonical owned schemas.`);
