# Brain versioning

Brain follows the [LastDB app versioning policy](https://github.com/EdgeVector/lastdb/blob/main/docs/app-versioning.md).

Brain 1.0.0 establishes the stable contract below. It preserves the behavior,
records and configuration of 0.13.1; it performs no data conversion and adds no
runtime, SDK or required-app dependency. Its MCP schema declaration is corrected
to describe the metadata those records already returned, so a standards client
can validate them without changing the response values.

## Release numbers

- **MAJOR** changes an existing public contract incompatibly: CLI commands or
  flags, exit behavior, JSON or MCP input/output, configuration, persisted
  records, schema identities, keys, or required dependency/runtime support.
- **MINOR** adds a compatible feature. Existing inputs and data must keep their
  meaning. New optional JSON fields and new commands or MCP tools can qualify
  when existing consumers continue to work.
- **PATCH** fixes behavior or documentation while preserving that contract.

Before 1.0, Brain's 0.x minor releases could change experimental contracts.
Historical version numbers are not a measure of age or adoption. Stable major
versions commit to compatibility; they do not permit data loss. A format
change needs an explicit, complete conversion and recovery plan even in a major
release. Never infer a safe conversion from matching field names or values.

The package and signed registry manifest carry the same version. CLI and MCP
version metadata derive from `package.json`; an existing source-checkout suffix
may identify the commit. Registry channels remain an independent distribution
choice. A `stable` channel does not turn a 0.x app into a stable public contract.

## Stable public contract

The starting point is the accepted 0.13.1 source
`f2da07347ac4ef57bd23fc26ee10fa8363dc0c7c`, with these supported surfaces:

| Surface | Compatibility promise |
| --- | --- |
| CLI | Keep the commands, subcommands, flags, aliases, defaults and input validation exposed by `brain help` and `brain help <command>`. Keep success, usage-error and operational-error exit behavior. Human progress text is descriptive; scripts use the documented JSON or field projection. |
| CLI JSON | Preserve each command's existing object, array or page envelope, field names, value types, meaning and error codes. In `--json` mode, keep stdout parseable and place diagnostics on stderr. Optional fields remain conditional. |
| MCP | Keep `brain_search`, `brain_ask`, `brain_find`, `brain_get`, `brain_list`, `brain_backlinks`, `brain_put`, `brain_status`, `brain_append`, `brain_tag`, `brain_delete` and `brain_link`, their declared input aliases and defaults, and their structured output/error envelopes. Initialization and tool discovery remain available before configuration exists; configuration errors are reported when a tool needs it. |
| Records | Preserve the ten record types, their fields and status meanings, per-type slug identity, timestamps, full-body reads, append semantics, shrink protection, links and attachment bytes/pointers. Mutations use the resolved primary identity and retain unrelated fields. |
| Storage | Preserve every owned schema, canonical identity and field map in `lastdb-app.json`, record-key order, marked alternate fields, list pages, cursor meaning, body/chunk records and native file pointers. Field-definition reuse does not share record values. |
| Configuration | Keep `configVersion: 4`, `storageModel: multi-key-v1`, schema addresses/identities and field aliases readable. Keep `BRAIN_CONFIG` precedence, launcher-provided `LASTDB_APP_DATA`, and SDK socket selection through `LASTDB_SOCKET_PATH` or `LASTDB_HOME`. Do not silently replace another configuration or initialize a different node. |
| Dependencies | Brain requires `lastseek` `^0.8.0`. Brain runs the `lastseek` CLI, and LastSeek runs as itself with its own socket, grants and data folder. Bun 1.3.10 remains the minimum. `search` and `ask` still use bounded keyword-head fallback when the LastSeek index is not ready; `find` and explicit index operations report that they need it. |

The contract includes supported argument aliases such as `-n`/`--limit`,
`--expand`/`--llm`, the accepted `--no-llm` no-op, MCP `query`/`question`, and
MCP append's `chunk`/`text`/`body` inputs and file/base64 forms. Removing an alias
is a breaking change even when the canonical spelling stays available.

`get` and its MCP equivalent share the existing record shape, including body,
timestamps and conditional relationship/body-window metadata. `list` returns a
page envelope (`items`, `total`, `truncated`, optional `next_page`) or its
existing count/miss envelope. List and search results are bounded samples,
not a census. Cursors are opaque to callers; a compatible release must keep
already issued supported cursors usable within their documented scope.

Rank scores, result membership as data changes, timing, progress text, source
paths, generated identities and opaque cursor bytes are not fixed values.
Changes to their documented meaning or bounds can still break compatibility.
`raw` preserves Brain's method/path/body forwarding and exit behavior; the
target LastDB API owns its response contract. Undocumented internal TypeScript
imports are not a separate supported library API.

## Qualifying 1.0.0

The required CI operation uses one generated LastDB session and Brain
configuration. It writes records with exact 0.13.1 source, activates the
candidate, reads and updates that preserved data, reopens the same session, and
captures normal CLI and MCP metadata/results. Review the captured record/body
and attachment digests, configuration/schema/alias metadata, CLI/MCP versions
and owned cleanup before publishing 1.0.0. These are real app operations with
manual review, not a fixture or assertion suite.

The promotion leaves the SDK lock, schema/access definitions, key layouts,
install instructions and required dependencies unchanged. The accompanying MCP
declaration repair preserves existing CLI/MCP response values and validates the
original failing standards-client read on the candidate. The old source's MCP
error remains visible as baseline evidence. Open material correctness or
data-loss defects block promotion.

Brain 1.0.1 repairs semantic result addressing for optional LastSeek releases
that return canonical schema hashes. Brain resolves those identities through
its existing read-granted schema metadata and keeps configured registry
addresses, record keys and JSON/MCP result shapes unchanged. Unavailable or
ambiguous address metadata is an operational error, not an empty match list.

Brain 1.0.2 enforces one search result per record type and slug before applying
the page limit or reading record bodies. Both normal and exact search retain
the highest-ranked match for each record, so repeated fragments cannot consume
several page positions. Primary keys, batched reads and response shapes remain
unchanged. Qualification includes an ordinary append to the existing long
generated record followed by raw LastSeek, normal and exact Brain searches.

Brain 2.0.0 makes LastSeek a required dependency (2026-12-11). Under the
LastDB app sandbox an undeclared app cannot be run from Brain, so every
`search` and `ask` had silently fallen back to keyword heads. Brain now
declares `lastseek` `^0.3.8` and the `dependency_data` launcher extension,
which lets LastSeek use its own data folder inside Brain's sandbox. Install
asks for consent to the added extension. Records, schemas, keys,
configuration and CLI/MCP shapes are unchanged.

Brain 2.0.1 removes the `dependency_data` launcher extension from its access
declaration (2026-12-11). A declared dependency is a plain dependency: Brain
runs the `lastseek` CLI, and LastSeek runs with its own app id, socket, grants
and data folder, which the LastDB launcher provides for every declared
dependency. Brain's own access narrows; records, schemas, keys, configuration,
dependencies and CLI/MCP shapes are unchanged.

Brain 3.0.0 moves to the strict LastDB API contract (2026-12-11): app API
version 2 and `@lastdb/app-sdk` 2.0.0, whose client is generated from the
contract and speaks node API 62. It needs a LastDB node that serves that
contract and does not run on an older node. Every node call is a generated client method; the SDK checks each
request and reply, retries retryable refusals and splits long lists, so Brain's
own version gate, retry and batch splitting are gone. Errors map from the
contract `Error` (`code`, `message`, `detail`). The manifest declares
`app_api_version: 2` and no longer carries `field_data_classifications`, which
the node never stored. `brain raw` accepts GET and POST only, the two methods
of the contract. Records, schemas, keys, configuration and CLI/MCP shapes are
unchanged.

Brain 3.1.0 moves to `@lastdb/app-sdk` 2.0.3 (2026-12-12), which speaks node
API 65 (one schema id per definition). An SDK 2.0.0 client refuses an API 65
node, and the registry listing carries the new schema definition ids. The
required dependency becomes `lastseek` `^0.5.0`, the LastSeek release on the
same SDK; LastSeek 0.4.0 and older cannot run on an API 65 node. Records,
schemas, keys, configuration and CLI/MCP shapes are unchanged.

Brain 4.0.0 moves to LastDB app API 3 (2026-12-12): `@lastdb/app-sdk` 3.0.0
and `app_api_version: 3` in the manifest. A node binds one app API version and
the registry files a listing under it, so this release runs only on a LastDB
node that serves app API 3; a node on app API 2 keeps resolving Brain 3.1.0.
The declared schemas no longer carry `owner_app_id`, which app API 3 refuses in
a declaration: the node names each schema `brain/<Name>` from the app that
declares it, as before. The required dependency becomes `lastseek` `^0.6.0`,
the first LastSeek release on app API 3. `brain doctor` now asks
`GET /v1/version` for its `node-api-version` line and reports a node that
serves another app API version; no other command sends that request. Records,
schemas, keys, configuration and CLI/MCP shapes are unchanged.

## 5.0.0

This release requires LastDB app API 5. Nodes on earlier app APIs must use the previous compatible release. Required app versions are `lastseek ^0.7.0`.

5.0.1 reads the compatibility hint from the installed SDK. The app API and data are unchanged.

## 6.0.0

Brain 6 requires LastDB app API 6 and LastSeek `^0.8.0`. The SDK is 7.8.0.
The manifest now groups each field declaration with its type and key marks.
Keep the existing schema identities, keys, field aliases and stored config.
Nodes on app API 5 continue to resolve Brain 5 with LastSeek 0.7.x.

6.0.1 no longer needs a saved configuration under the LastDB launcher. With no
`config.json` in the launcher's `LASTDB_APP_DATA` folder, Brain uses the local
configuration that `brain init` writes, so a database bound after installation
works at once. A saved file still wins, and a direct launch or a `BRAIN_CONFIG`
path still reports a missing file. Records, schemas, keys and CLI/MCP shapes are
unchanged.

6.0.2 retries `new`, `status`, `tag` and `link` when a concurrent writer causes
a write conflict, reports a failed LastSeek search on stderr, and removes the
unused Search app fallbacks behind `find` and the doctor search probe, including
the `LASTDB_SEARCH_*` overrides. It also corrects the agent instructions, the
find-knowledge skill and a doctor disclosure line. Records, schemas, keys,
dependencies and CLI/MCP shapes are unchanged.

6.0.4 prints `linked_from: (none)` on `brain get` when no reverse-link page
exists for a slug—or `linked_from: (unindexed)` when the list-page schema is
unconfigured—instead of `index record absent` and a `brain reindex` hint.
Records, schemas, keys, dependencies and JSON/MCP shapes are unchanged.
