# Brain

**Save what you learn and find it again. Decisions, designs and references in LastDB, shared with your team, with a CLI and an MCP server for agents.**

A [LastDB](https://lastdb.com) app. LastDB lets you build collaborative apps without running infrastructure.

[App page](https://lastdb.com/apps/brain) · [All apps](https://lastdb.com/apps) · [Install LastDB](https://lastdb.com/docs/install) · [Build an app](https://lastdb.com/developer)

Brain stores long-lived knowledge in LastDB and exposes it through a CLI and
MCP server. Its ten record types are `design`, `task`, `concept`, `preference`,
`reference`, `agent`, `project`, `spike`, `sop` and `decision`.

Brain 1.0 preserves the behavior and stored data of 0.13.1. The
[versioning contract](VERSIONING.md) defines compatibility for CLI, JSON, MCP,
configuration, schemas, keys and dependencies. The major version is a
compatibility commitment, independent of an app's age or registry channel.

## Install and configure

Use Bun 1.3.10 or later and a LastDB release that grants the
`dependency_data` launcher extension. Installing Brain also installs its
LastSeek dependency. Install through the signed registry:

```sh
lastdb app install brain --accept-install
brain --version
brain init
```

The launcher supplies the app's authorized socket and data directory. The SDK
uses `LASTDB_SOCKET_PATH`, otherwise the selected `LASTDB_HOME` (default
`~/.lastdb`). Use `lastdb status` to inspect that node. Local initialization
confirms access through the owner socket. Existing `brain init --grant-consent`
and `--yes` callers remain supported. Remote nodes retain their supported
capability approval flow.

`BRAIN_CONFIG` selects an explicit configuration. Otherwise Brain uses
`config.json` under launcher-provided `LASTDB_APP_DATA`, or `~/.brain` for a
direct launch. The current format is `configVersion: 4` and
`storageModel: multi-key-v1`. It records schema addresses, canonical identities
and field aliases. An app version change does not rewrite that configuration.

```sh
brain concept new keyed-reads --title "Keyed reads" --body "Read records by a known key."
brain get keyed-reads --type concept --json
printf 'Keep the primary key when updating.\n' | brain append keyed-reads --type concept --json
brain tag keyed-reads --type concept --add storage --json
brain list --type concept --json
```

`put` reads Markdown from stdin. Supply a type and slug in frontmatter or the
corresponding arguments; conflicting values are refused:

```sh
brain put <<'NOTE'
---
type: reference
slug: storage-reference
title: Storage reference
tags: [storage]
---
The record's complete body.
NOTE
```

`put` replaces the body. Use `append` to grow an existing note without a
get/edit/re-put cycle. Large bodies use Brain's body/chunk records and are
hydrated by reads. Preserve the existing shrink protection; MCP offers an
explicit `allow_shrink` override when replacement is intentional.

## CLI

Run `brain help` or `brain help <command>` for the full supported options,
status values and examples. Existing argument aliases remain supported.

| Command family | Purpose |
| --- | --- |
| `init`, `which`, `doctor` | Initialize configuration, locate the installation, or inspect health. Plain `doctor` is read only; its optional write/freshness/MCP operations are explicit. |
| `<type> new`, `put`, `append`, `get` | Create, replace, append to, or read records. `task new --design` records a parent relationship. |
| `list`, `status`, `tag` | Read one page or count, read/change a status, or edit tags. |
| `link`, `backlinks`, `graph` | Maintain relationships and read bounded relationship pages/traversals. |
| `search`, `ask`, `find`, `index` | Retrieve ranked records or request a LastSeek index operation. |
| `attach`, `attachments`, `detach`, `attachment get` | Store, list, detach, or retrieve attachment bytes. |
| `delete` | Delete by slug, or preview a bounded selector before using `--yes`. |
| `gates`, `gate` | Read or update the existing structured human-gate record. |
| `reindex` | Repair named list/keyword/directory keys from explicitly supplied source slugs. |
| `raw` | Forward a supported method/path/body to LastDB; LastDB owns the target route's contract and permissions. |
| `admin-snapshot` | Publish or deliver the privacy-safe admin rollup through its configured endpoint. |
| `mcp`, `mcp install`, `mcp instructions`, `hook session-start` | Serve MCP or print/install the existing agent integration. |

Use `--json` where the command exposes it. The envelope is specific to that
command; diagnostics go to stderr. `get`, `list` and `ask` also accept
repeatable or comma-separated `--field` paths:

```sh
brain get keyed-reads --type concept --field slug,status
brain list --type concept --field slug,status
```

Typed reads use the record's known key. Untyped lookup uses Brain's type
directory; pass `--type` when an identity is ambiguous. A list response is a
bounded page with `items`, `total`, `truncated` and optional `next_page`, not a
complete inventory. Keep the returned cursor opaque. Count mode has a separate
count/miss envelope. Search is bounded too; neither list nor search establishes
complete membership or absence for a data conversion.

Each schema owns its record values. Reusing canonical field definitions does
not propagate values between schemas. LastDB computes marked alternate-key
entries from records. Brain keeps canonical field mapping separate from local
command field names. Preserve schema identities, key order, primary mutation
keys, cursors and complete membership during any explicit conversion.

## Search and attachments

LastSeek is a required dependency. Brain declares the `dependency_data`
launcher extension so LastSeek can use its own data folder inside Brain's
sandbox. Brain requests an index during initialization without
waiting; `brain index --wait` explicitly waits for its build. LastSeek owns its
index directory. Brain reads ranked records from LastDB and falls back to
bounded keyword heads when the LastSeek index is not ready. `ask --expand`
(alias `--llm`) opts into query expansion; the default needs no LLM key.
`find` and explicit index operations report that they need LastSeek when it
is unavailable. Ranking and membership can change with data and index state.

Attachment bytes remain LastDB-native files referenced by Brain records.
Retrieval verifies their SHA-256. The attachment body is not search-indexed;
its filename is metadata. Detaching changes the attachment list and does not
promise immediate physical reclamation. LastDB owns encryption, backup and
safe storage cleanup.

## MCP

The signed app installs `brain-mcp`. Run it over stdio or use `brain mcp`.
CLI and MCP metadata derive their version from `package.json`; a source
checkout may append the existing commit suffix. The server serves `initialize`
and `tools/list` before configuration exists. A tool that needs missing or
invalid configuration returns its normal MCP error envelope.

The twelve tools are:

| Read | Write |
| --- | --- |
| `brain_search` | `brain_put` |
| `brain_ask` | `brain_status` |
| `brain_find` | `brain_append` |
| `brain_get` | `brain_tag` |
| `brain_list` | `brain_delete` |
| `brain_backlinks` | `brain_link` |

Declared schemas describe inputs and `structuredContent`; text content remains
the readable fallback. `brain_get` supports its existing exact slug/query
resolution and body windows. `brain_ask` accepts `question` as an alias for
`query`. `brain_append` keeps its chunk/text/body aliases and file/base64 forms.
Continue large reads with the returned window metadata or append server-side;
do not replace a full record with a partial window. MCP write errors use
`isError`. The stdio server inherits its launching user's configured authority;
it is not a separate network authentication boundary.

## Development and release qualification

Product code belongs in an isolated worktree. Required CI runs source
syntax/type/manifest checks and real operations on a generated `lastdb dev`
session. The 1.0 operation preserves data written by exact 0.13.1 source,
activates the candidate, captures CLI/MCP results, reopens the same session and
records owned cleanup for manual review. CI summaries and temporary artifacts
carry the evidence; raw captures do not belong in Git.

LastDB builds and app product qualification run in CI. Tests and fixture
harnesses are retired. See [VERSIONING.md](VERSIONING.md) for release criteria.

## Contributing

Open issues and pull requests in this repository. LastDB's
[contributing guide](https://github.com/EdgeVector/lastdb/blob/main/CONTRIBUTING.md)
and [code of conduct](https://github.com/EdgeVector/lastdb/blob/main/CODE_OF_CONDUCT.md)
apply here too. Ask questions in
[LastDB Discussions](https://github.com/EdgeVector/lastdb/discussions).
