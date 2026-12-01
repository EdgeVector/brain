# Brain record storage

Each record type owns its values in one schema.
Canonical fields supply field names, types, descriptions, and classifications.
Canonical field reuse does not share a record value between schemas.
Equal slugs in different record types remain distinct records.

Each record schema supports a primary key and fields marked as alternate keys (`field_keys` in `lastdb-app.json`):

- The primary key uses the record slug.
- `updated_at` is a sorted field (`largest_first`). A read through it lists every record, newest first.
- `status` is an alternate key ordered by `updated_at`, newest first. A read gives the status as the hash.
- On Task, `design_slug` is an alternate key with the same order. A read gives the design slug as the hash.
- Records that tie on the time come in the order of the primary key, which is the slug.
- A record with no value for a marked field has no entry under it. `updated_at` is typed `DateTime`, so the order is the order of the instant.

LastDB computes the entries from the record in the transaction of the write. The app sends no key value.
A read refused with `alternate key filling` is sent again.
Readers retain the primary identity in each result.
A mutation uses the primary identity.
A cursor retains its scope and the last complete order key.
A query page stays inside the native read budget of one request.
The page size falls as the requested field count rises. The maximum is 128 records.
The app returns the complete server cursor unchanged, including its `comparison` value.

Tags, links, keyword pages, and exact counts remain separate app records.
They describe relationships or derived state that an alternate key does not replace.
A source write and its required app records use the app mutation plan.
The app requires a durable receipt before it reports a durable write.

## Existing app data

Normal initialization creates the current layout directly.
A config must set `storageModel` to `multi-key-v1`.
Source changes do not authorize a change to the primary database or its archive.

## CI measurements

The Brain read workflow compares exact app and daemon revisions.
Each app uses normal initialization on its own generated home.
Both arms use one LastDB revision at API 29 or later, so the comparison measures the app change.
No arm converts a home in place.

Read measurements use 1,000 records, three paired repeats,
one restart call per operation, and five subsequent warm calls.
The bodies retain the original complete generated text, approximately 4.6 KB each.
The workflow measures these real app operations:

- Read one full record by key.
- Read the first ordered page.
- Read all summaries.
- Read all full records.
- Read the admin snapshot counts.
- Preview a bulk delete selection.
- Read the source records for a migration.
- Use the keyword fallback with LastSeek absent.

Operational measurements retain the 128-record pass and three 1,024-record passes.
Each body contains 4,096 bytes.
The app creates each record with one commit, as `brain put` does.
Update, delete, and title-only mutation samples each change one record.
The checks verify exact membership, values, counts, body values, and restart recovery.
Creation, update, delete, and title-only samples use distinct operations.

The workflow requires the exact definitions from the app manifest before it builds a daemon.
`ENVIRONMENT: dev` selects that environment for the check and for both daemons.
It does not replace missing definitions with system schemas or local names.
The required `benchmark-complete` check retains all operation and upload gates.
CI summaries and verified artifacts retain the measurements.
No primary data or local benchmark participates.
