// `brain tag <slug> --add T[,T] --rm T[,T]` — mutate only a record's tags.
//
// This is the tag-side sibling of `status`: resolve the live record, apply a
// set add/remove to `tags`, then seal and write the stored fields. A hydrated
// body must not replace the short field. Re-adding an existing
// tag or removing an absent one is a no-op success.

import { BrainError, type Verbose } from "../client.ts";
import { newWriteClientFromCfg } from "../write-context.ts";
import type { Config } from "../config.ts";
import { resolvePrintSink } from "../format.ts";
import {
  normalizeSlug,
  nowIso,
  resolveBySlug,
  schemaHashFor,
  updateFieldsFrom,
} from "../record.ts";
import { type RecordType } from "../schemas.ts";
import {
  buildResidentWritePlan,
  commitResidentWritePlan,
  recordFromPrimaryFields,
  withConflictRetry,
} from "../resident-write-plan.ts";
import { formatIndexNotes } from "../write-confirmation.ts";

export type TagOptions = {
  cfg: Config;
  slug: string;
  add?: readonly string[];
  rm?: readonly string[];
  type?: RecordType;
  verbose?: Verbose;
  print?: (line: string) => void;
  onResult?: (payload: TagResult) => void;
};

export type TagResult = {
  action: "tags_changed";
  type: RecordType;
  slug: string;
  added: string[];
  removed: string[];
  tags: string[];
};

export function parseTagList(values: readonly string[] | undefined): string[] {
  if (values === undefined) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const raw of values) {
    for (const piece of raw.split(",")) {
      const tag = piece.trim();
      if (tag.length === 0) continue;
      if (seen.has(tag)) continue;
      seen.add(tag);
      out.push(tag);
    }
  }
  return out;
}

function applyTagMutation(
  existing: readonly string[],
  add: readonly string[],
  rm: readonly string[],
): { tags: string[]; added: string[]; removed: string[] } {
  const removeSet = new Set(rm);
  const addSet = new Set(add);
  const tags = existing.filter((tag) => !removeSet.has(tag));
  const beforeAdd = new Set(tags);
  for (const tag of add) {
    if (!beforeAdd.has(tag)) {
      tags.push(tag);
      beforeAdd.add(tag);
    }
  }

  const oldSet = new Set(existing);
  const newSet = new Set(tags);
  const added = add.filter((tag) => !oldSet.has(tag) && newSet.has(tag));
  const removed = rm.filter((tag) => oldSet.has(tag) && !newSet.has(tag) && !addSet.has(tag));
  return { tags, added, removed };
}

export async function tagCmd(opts: TagOptions): Promise<void> {
  const print = resolvePrintSink(opts);
  const slug = normalizeSlug(opts.slug);
  const add = parseTagList(opts.add);
  const rm = parseTagList(opts.rm);
  if (add.length === 0 && rm.length === 0) {
    throw new BrainError({
      code: "missing_tag_mutation",
      message: "tag: pass at least one non-empty --add or --rm value.",
      hint: "Example: `brain tag my-record --add owner:brain` or `brain tag my-record --rm stale`.",
    });
  }

  const { node } = newWriteClientFromCfg(opts.cfg, opts.verbose);
  // A conflict refusal wrote nothing. Each attempt reads the record again and
  // applies the tag change to what the other writer left.
  const { only, result, indexNote } = await withConflictRetry(async () => {
    const only = await resolveBySlug({
      node,
      cfg: opts.cfg,
      slug,
      type: opts.type,
      recoveryVerb: "tag",
    });

    const result = applyTagMutation(only.record.tags, add, rm);
    let indexNote = "";
    if (result.added.length > 0 || result.removed.length > 0) {
      const hash = schemaHashFor(only.type, opts.cfg);
      const now = nowIso();
      const fields = updateFieldsFrom(only.record, only.type, {
        tags: result.tags,
        updated_at: now,
      });
      const plan = await buildResidentWritePlan({
        node,
        cfg: opts.cfg,
        type: only.type,
        previous: only.record,
        next: recordFromPrimaryFields(fields),
        schemaHash: hash,
        primaryFields: fields,
        now,
        // The body does not change, including any stored frontmatter edges.
        preserveStoredEdges: true,
        ...(opts.verbose ? { verbose: opts.verbose } : {}),
      });
      const receipt = await commitResidentWritePlan({ node, plan, type: only.type, slug });
      indexNote = formatIndexNotes(receipt.indexNotes);
    }
    return { only, result, indexNote };
  });

  const parts = [
    ...result.added.map((tag) => `+${tag}`),
    ...result.removed.map((tag) => `-${tag}`),
  ];
  print(
    parts.length === 0
      ? `tags unchanged for ${only.type} ${slug}`
      : `tags changed for ${only.type} ${slug}: ${parts.join(" ")}${indexNote}`,
  );
  opts.onResult?.({
    action: "tags_changed",
    type: only.type,
    slug,
    added: result.added,
    removed: result.removed,
    tags: result.tags,
  });
}
