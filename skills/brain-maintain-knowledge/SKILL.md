---
name: brain-maintain-knowledge
description: "Create or update durable Brain knowledge, append decisions and rationale, and verify typed records without duplicating them."
---

# Maintain knowledge

1. Choose the intended database and record type. Read a known existing record with `brain get "$slug" --type "$type" --json`. Search by topic only when the identity is unknown.
2. To add text to an existing body, pipe Markdown to `brain append "$slug" --type "$type" --json`. Preserve the record's identity and existing body.
3. For a new record or an intentional complete replacement, supply Markdown on stdin to `brain put`. Use opening and closing `---` frontmatter fences with `type`, `slug`, and `title`. Use the complete intended body for an existing record. Refer to secrets by locator.
4. Read the same typed key again and verify the recorded text and metadata. If the command refuses a shrink, conflict, or write capability, inspect its reason instead of overriding it.

`brain tag "$slug" --type "$type" --add "$tag" --json` updates tags without replacing the body. Use `brain help status` for the status values of the record type.
