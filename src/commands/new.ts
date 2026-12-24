// `brain <type> new <slug>` — table-driven record creator.
//
// One creator for all record types. Pre-Phase-6 only `design new` and
// `task new` existed as ergonomic verbs; later types were reachable only via `brain put
// --type <t>` even though their schemas were fully registered. This shared
// implementation closes that gap without duplicating the slug-exists guard,
// the keyed-read retry, or the parent-design dangling-ref
// check across six near-identical copies.
//
// Only `task` has a per-type extra (`--design <slug>`); the others share the
// common option set. The flag is rejected loudly on non-task types rather
// than silently ignored.

import { BrainError, type Verbose } from "../client.ts";
import { newWriteClientFromCfg } from "../write-context.ts";
import type { Config } from "../config.ts";
import { capitalize } from "../format.ts";
import {
  crossTypeSlugNote,
  findBySlug,
  findCrossTypeSlugCollisions,
  nowIso,
  type ReadRetryOptions,
  schemaHashFor,
  validateSlug,
} from "../record.ts";
import { BRAIN_LIST_PAGE_SCHEMA_KEY, RECORDS, type RecordType } from "../schemas.ts";
import {
  buildResidentWritePlan,
  commitResidentWritePlan,
  withConflictRetry,
  recordFromPrimaryFields,
} from "../resident-write-plan.ts";
import {
  writeDurabilityOf,
  type WriteDurability,
} from "../write-confirmation.ts";

export type RecordNewOptions = {
  cfg: Config;
  type: RecordType;
  slug: string;
  title: string;
  body: string;
  tags: string[];
  // Only valid for `task` (the one type with a `design_slug` field). Set
  // on any other type and recordNew rejects with `design_flag_unsupported`
  // before any I/O.
  designSlug?: string;
  force?: boolean;
  verbose?: Verbose;
  // Tunables for the post-write VECTOR-index confirmation (read-after-write
  // `brain search` parity — see `confirmVectorIndexed`). Production callers
  // leave this unset and inherit the short bounded budget; tests pin attempts +
  // inject a no-op sleep so a timed-out probe is observable without backoff.
  vectorVerifyOptions?: ReadRetryOptions;
};

export type RecordNewResult = {
  // True when the record persisted but the bounded vector-index confirmation
  // timed out — an immediate `brain search` may miss it. Mirrors
  // `PutResult.indexPending`; the CLI prints an honest "index still catching
  // up" note and surfaces it under `--json`.
  indexPending: boolean;
  // What the node said about flushing this create to disk. Only `durable`
  // means on disk; `unreported` means this node does not answer at all.
  durability: WriteDurability;
  // The record persisted but its record-list index entry did not. Distinct from
  // `indexPending` (timing): this is permanent until the index is rebuilt,
  // because list/ask/BM25 read the type-list partition. Same field as put.
  listIndexFailed: boolean;
};

export async function recordNew(opts: RecordNewOptions): Promise<RecordNewResult> {
  validateSlug(opts.slug);
  const entry = RECORDS[opts.type];

  if (opts.designSlug && opts.designSlug.length > 0 && !entry.hasDesignSlug) {
    throw new BrainError({
      code: "design_flag_unsupported",
      message: `--design is only valid for task records (got ${opts.type}).`,
      hint: "Drop --design, or use `brain task new` to link a task to a parent design.",
    });
  }

  const { node } = newWriteClientFromCfg(opts.cfg, opts.verbose);
  const hash = schemaHashFor(opts.type, opts.cfg);

  // A conflict refusal wrote nothing. Each attempt repeats the duplicate and
  // parent checks before it plans again.
  let collisionNoted = false;
  const receipt = await withConflictRetry(async () => {
    if (!opts.force) {
      // Duplicate guard via a keyed point-read (`findBySlug`): authoritative
      // (found-or-not) without scanning, so it never fails open on an empty-page
      // flake and a genuinely-new record returns absent in one query. Same
      // point-read put.ts uses for its existence check.
      const existing = await findBySlug(node, opts.type, hash, opts.slug);
      if (existing) {
        throw new BrainError({
          code: "slug_already_exists",
          message: `${capitalize(opts.type)} with slug "${opts.slug}" already exists.`,
          hint:
            opts.type === "task"
              ? "Use --force to overwrite, or pick a different slug."
              : "Use --force to overwrite (re-creates with the values you passed), or pick a different slug.",
        });
      }
    }

    // Validate the design exists, if provided — same dangling-ref rule as link.
    // A keyed point-read (`findBySlug`) resolves a real `dangling_design_slug` in
    // one query (authoritative found-or-not) and still finds a valid parent on a
    // >100-row schema. Same point-read put.ts uses for its existence check.
    if (entry.hasDesignSlug && opts.designSlug && opts.designSlug.length > 0) {
      const designHash = schemaHashFor("design", opts.cfg);
      const parent = await findBySlug(node, "design", designHash, opts.designSlug);
      if (!parent) {
        throw new BrainError({
          code: "dangling_design_slug",
          message: `Cannot link task "${opts.slug}" to design "${opts.designSlug}" — that design does not exist.`,
          hint: "Create the design first (`brain design new ...`), or omit --design.",
        });
      }
    }

    // Cross-type slug-collision NOTE (best-effort, non-fatal). Slugs are unique
    // per-type but allowed to collide across types; every bare-slug read/update
    // verb is keyed by slug, so a cross-type collision quietly arms an
    // `ambiguous_slug` trap for later `get`/`status`/`delete`. Warn the dev at
    // creation, naming `--type` concretely. The probe is swallowed on any error
    // (see findCrossTypeSlugCollisions) so it can never block or fail the create.
    // Gated on `!opts.force` to honor the documented "--force skips the lookups"
    // contract (force is a deliberate re-create from scratch; it does no reads).
    if (!opts.force && !collisionNoted) {
      collisionNoted = true;
      const collisions = await findCrossTypeSlugCollisions(node, opts.cfg, opts.type, opts.slug);
      const note = crossTypeSlugNote(opts.type, opts.slug, collisions);
      if (note) console.error(note);
    }

    // --force intentionally skips the lookup and stamps a fresh created_at.
    // It's a deliberate "re-create from scratch" — callers wanting upsert
    // semantics (preserve created_at) should use `brain put` instead.
    const now = nowIso();
    const fields: Record<string, unknown> = {
      slug: opts.slug,
      title: opts.title,
      body: opts.body,
      status: entry.defaultStatus,
      tags: opts.tags,
      created_at: now,
      updated_at: now,
    };
    if (entry.hasDesignSlug) {
      fields.design_slug = opts.designSlug ?? "";
    }
    const record = recordFromPrimaryFields(fields);
    const plan = await buildResidentWritePlan({
      node,
      cfg: opts.cfg,
      type: opts.type,
      schemaHash: hash,
      previous: null,
      next: record,
      primaryFields: fields,
    });
    return commitResidentWritePlan({
      node,
      plan,
      type: opts.type,
      slug: opts.slug,
    });
  });
  return {
    indexPending: true,
    listIndexFailed: (opts.cfg.schemaHashes[BRAIN_LIST_PAGE_SCHEMA_KEY] ?? "") === "",
    durability: writeDurabilityOf(receipt),
  };
}
