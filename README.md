# Brain

**Save what you learn and find it again. Decisions, designs and references in LastDB, shared with your team, with a CLI and an MCP server for agents.**

A [LastDB](https://lastdb.com) app. LastDB lets you build collaborative apps without running infrastructure.

[App page](https://lastdb.com/apps/brain) · [All apps](https://lastdb.com/apps) · [Install LastDB](https://lastdb.com/docs/install) · [Build an app](https://lastdb.com/developer)

Brain stores long-lived knowledge in LastDB and exposes it through a CLI and
MCP server. Its ten record types are `design`, `task`, `concept`, `preference`,
`reference`, `agent`, `project`, `spike`, `sop` and `decision`.

Release compatibility: [VERSIONING.md](VERSIONING.md).

## Install

Install through the signed registry:

```sh
lastdb app install brain --accept-install
brain --version
brain init
```

## Use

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

`put` replaces the body. Use `append` to grow an existing note. Run `brain help`
or `brain help <command>` for the full options.

## MCP

The signed app installs `brain-mcp`. Run it over stdio or use `brain mcp`.
`brain mcp install` registers Brain with an agent, `brain mcp instructions`
prints the agent instructions, and `brain doctor --mcp` checks the setup.

The twelve tools are:

| Read | Write |
| --- | --- |
| `brain_search` | `brain_put` |
| `brain_ask` | `brain_status` |
| `brain_find` | `brain_append` |
| `brain_get` | `brain_tag` |
| `brain_list` | `brain_delete` |
| `brain_backlinks` | `brain_link` |

## Development

Required CI runs source checks and real operations on a generated `lastdb dev`
session. See [VERSIONING.md](VERSIONING.md) for release criteria.
