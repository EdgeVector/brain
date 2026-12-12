# Brain multi-key schemas

Each Brain schema owns its record values. Canonical fields still reuse their definitions.
Brain speaks the strict LastDB API contract, app API version 2, through `@lastdb/app-sdk` 2.0.0 (node API 62); the generated client checks every request and reply. That node owns the values of every schema that an app declares.
Fields marked as alternate keys belong to the source record schema. LastDB computes their entries from the record in the transaction of a mutation.

The compact list locator keeps its external digest key and sole page field. Its schema key stays empty and it has no alternate keys.
Owned setup declares this shape like the other schemas. It needs no conversion capability, because a fresh home holds no shared locator.
The app does not invent a stored hash field or reconstruct API keys.

Each record kind marks `updated_at` as sorted (newest first) and `status` as an alternate key ordered by `updated_at`. Task also marks `design_slug`. Ties come in slug order. Tags, links, graph edges, counts, and body files remain separate records that own their values. A list cursor belongs to one filter.

A config must set `storageModel` to `multi-key-v1`. Any other value is `config_invalid`.

Ten field descriptions and purpose statements in `src/schemas.ts` still name `fbrain`.
They stay unchanged because the signed definition identity includes them.

## CI comparison

The CI comparison runs the earlier app and this app on one LastDB revision, so it measures the app change.
Each app initializes its own generated home. No home is converted in place.
The workload uses generated data on owned CI homes.
It checks logical record membership, order, bodies, updates, and cursors.
Logical record counts must remain correct.
The primary does not participate in this check.

Reads through a marked field name the canonical field (for example `knowledge_record_updated_at`). The app sends no alternate-key value in a write.
