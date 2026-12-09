---
name: brain-manage-attachments
description: "Attach and retrieve files on existing Brain notes, designs, and decisions using Brain's native file commands."
---

# Manage attachments

Resolve the target by typed slug and inspect it with `brain get "$slug" --type "$type" --json`. Run `brain help attach`, `brain help attachments`, and `brain help attachment` for the installed syntax.

Use `attach` to store the authorized local file on that record. Consult `attachments` for the exact attachment identity before fetching or detaching it. Use `attachment get` to retrieve it to an intended location and check the command's integrity result. A file body is fetched when needed. Search results can expose filename metadata without containing the file's contents.

In a shared database, confirm that the file can be shared there before attaching. Report the record and attachment identities, and avoid exposing file contents in status output.
