---
name: brain-find-knowledge
description: "Find and verify Brain decisions, notes, designs, and project context using typed reads and ranked search."
---

# Find knowledge

- Start with a known slug and type. For example, `brain get "$slug" --type decision --json`. Use the record body and status from that read. If the same slug can name more than one record, keep its type with the slug.
- For a topic, use `brain search "$query"` or `brain ask "$question"` and then read the relevant hits by typed slug. Pass `--expand` to `ask` only when query expansion is wanted. A fallback keyword result can still be followed by a point read.
- When several long probes are available (an error dump, key paragraphs), use `brain find --match "$a" --match "$b"`. It needs LastSeek.
- To follow relationships, use `brain backlinks "$slug"` for records that link to one record, or `brain graph neighbors "$slug"` and `brain graph path "$src" "$dst"` for typed edges. Each result is bounded.
- To see decisions that wait for a person, use `brain gates --open`. `brain gate add` and `brain gate clear` change them.
- Use `brain help <command>` for the installed command's filters. A list or ranked search is a bounded page or sample. Keep the cursor opaque. For a complete change or migration, use the exact source identities and follow all required pages or backlinks.
- When a user names an organization, resolve its installed Brain binding and run the same read in that database through the Org launcher. An ordinary Brain invocation uses its current local context.
