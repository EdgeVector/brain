/**
 * Search plane client for `brain find` and the doctor embedding probe.
 *
 * Semantic, schema-scoped k-NN through LastSeek (`lastseek search --app
 * brain`), a declared dependency. When LastSeek cannot answer, this returns
 * null and the caller reports that.
 *
 * The scope names brain passes (`uniqueSchemaHashes`) are the `brain/<Name>`
 * pins `brain index` registers. Search passes those same strings.
 */

import { lastSeekSchemaAddress, queryLastSeek } from "./lastseek-plane.ts";

export type SearchPlaneHit = {
  schema_name: string;
  key_hash: string | null;
  key_range: string | null;
  score: number;
  text: string;
  mutation_id?: string;
};

export type SearchPlaneQueryOpts = {
  query: string;
  k?: number;
  /** Stable command role for LastSeek operator metrics. */
  caller?: string;
  schemas?: string[];
  exact?: boolean;
  min_score?: number;
  verbose?: (line: string) => void;
};

/**
 * Query LastSeek. Returns null when LastSeek cannot answer. An empty array
 * means LastSeek answered and has no matches.
 */
export async function querySearchPlane(
  opts: SearchPlaneQueryOpts,
): Promise<SearchPlaneHit[] | null> {
  const verbose = opts.verbose ?? (() => {});

  // An unresolvable schema throws out of here on purpose: a confident empty
  // answer would hide that the index does not hold the schema.
  const seek = await queryLastSeek({
    query: opts.query,
    k: opts.k,
    caller: opts.caller,
    schemas: opts.schemas,
    exact: opts.exact,
    min_score: opts.min_score,
    verbose,
  });
  if (seek === null) return null;
  verbose(`search-plane: lastseek answered hits=${seek.length}`);
  return seek.map((h) => ({
    // Brain resolves hits against its runtime schema pins (`brain/<Name>`),
    // not LastSeek's canonical definition identity.
    schema_name: lastSeekSchemaAddress(h),
    key_hash: h.key_hash,
    key_range: h.key_range,
    score: h.score,
    text: h.text,
  }));
}
