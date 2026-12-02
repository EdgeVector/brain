// Graph-adjacency ranking boost for `brain ask` — phase 3 of the knowledge
// graph (design [[design-brain-knowledge-graph]]).
//
// WHAT IT DOES
// The hybrid ranker (BM25 + vector, fused with RRF) scores each record on its
// OWN text. A record that answers the query through its neighbours — the
// decision that a design settled, the proof a card produced — carries little
// of the query's vocabulary itself and therefore ranks low. This module adds a
// second, small signal: a record adjacent in the typed edge graph to a record
// the rankers already put near the top gets a bounded score increment.
//
// WHY IT IS SHAPED LIKE RRF
// The boost is expressed on the SAME scale as an RRF contribution:
//
//   boost(d) = weight * sum over adjacent seeds s of  1 / (k + rank(s))
//
// where `rank(s)` is the seed's 1-based fused rank and `k` is the RRF constant.
// Adjacency to the #1 hit is therefore worth `weight` of what a third ranker
// placing `d` first would be worth, and adjacency to a weaker seed is worth
// proportionally less.
//
// THE CEILING (the invariant that makes this safe to turn on)
// A boosted document is clamped to the score of the best-ranked seed that
// vouched for it, so it can rise to just under that seed but never above it.
// Without the clamp, one edge from the top hit could carry a rank-4 document
// to rank 1 whenever the top hit sat in only one ranker's list — the graph
// would be overruling the text that found the seed in the first place. With
// it, the boost re-orders the middle of the list, which is where the graph
// knows something the text does not, and the document the rankers were most
// confident about keeps its place.
//
// NO-SCAN CONTRACT
// Seeds are capped (`seedCount`, default 3) and the walk is exactly ONE hop.
// Each seed costs at most two keyed range reads (`readNeighbors` with
// direction `both`), so a boosted ask issues at most `2 * seedCount` extra
// reads regardless of corpus size. There is no traversal, no frontier, and
// nothing whose cost grows with the graph. A deeper walk belongs in
// `graph query`, which reports its own truncation.
//
// DEFAULT OFF
// Nothing here runs unless the caller passes the flag. The no-tests policy
// retired the synthetic evaluation gate; the default remains unchanged.

import type { } from "../client.ts";
import type { } from "../config.ts";
import type { GraphEdgeType } from "../graph-edge.ts";
import { } from "./rrf.ts";

/** Hard ceiling on seeds, independent of the caller's request. */
export const ADJACENCY_MAX_SEEDS = 10;
/**
 * Default weight.
 *
 * 0.5 means "adjacency to the top hit is worth half of what a third ranker
 * ranking you first would be worth". Chosen to move the middle of the list
 * without letting one edge outrank two independent text signals.
 */
export const ADJACENCY_DEFAULT_WEIGHT = 0.5;

/** One reason a document was boosted — the unit `--explain` prints. */
export type AdjacencyReason = {
  /** Slug of the seed hit this document is adjacent to. */
  seedSlug: string;
  /** 1-based fused rank of that seed before the boost. */
  seedRank: number;
  /** Typed edge that connects them. */
  edgeType: GraphEdgeType;
  /** `out` = the seed points at this document; `in` = it points at the seed. */
  direction: "out" | "in";
  /** This reason's addition to the document's fused score. */
  contribution: number;
};

/** The seed a boosted document may not overtake, and that seed's score. */
export type AdjacencyCeiling = {
  seedSlug: string;
  seedRank: number;
  score: number;
};

export type AdjacencyBoost = {
  /** Canonical doc id (`type::slug`). */
  id: string;
  slug: string;
  /** Score actually added, after the ceiling. Never exceeds `rawTotal`. */
  total: number;
  /** Sum of every reason's contribution, before the ceiling. */
  rawTotal: number;
  /** Set when the ceiling bound this document; null when it did not. */
  clampedBy: AdjacencyCeiling | null;
  reasons: AdjacencyReason[];
};

export type AdjacencyAttribution = {
  /** Seeds actually used, in fused order. */
  seeds: Array<{ slug: string; rank: number }>;
  /** Documents whose score changed, strongest boost first. */
  boosts: AdjacencyBoost[];
  /** Keyed range reads this boost issued. Two per seed when the walk ran. */
  reads: number;
  /**
   * Why the boost produced nothing, when it produced nothing.
   *
   * `null` means it ran normally. A boost that silently does nothing is
   * indistinguishable from a broken flag, so every no-op path names itself.
   */
  skipped: "edges-unavailable" | "no-seeds" | null;
};

export type AdjacencyOptions = {
  /** Top-N fused hits used as seeds. Clamped to [1, ADJACENCY_MAX_SEEDS]. */
  seedCount?: number;
  /** Scale factor on every contribution. Must be finite and >= 0. */
  weight?: number;
  /** RRF constant; keep in step with the fusion that produced `fused`. */
  k?: number;
};

export function resolveAdjacencyWeight(requested?: number): number {
  if (requested === undefined) return ADJACENCY_DEFAULT_WEIGHT;
  if (!Number.isFinite(requested) || requested < 0) {
    throw new Error(
      `graph-boost-weight must be a finite number >= 0, got ${JSON.stringify(requested)}.`,
    );
  }
  return requested;
}

/**
 * True when the flag is on for this process because of the environment.
 *
 * The CLI flag is the primary switch; the env var exists so the eval harness
 * and the MCP surface can turn the boost on for a whole run without every
 * call site growing an argument. Unset env => OFF, which is the default the
 * design requires.
 */
export function graphBoostEnabledByEnv(
  env: Record<string, string | undefined> = process.env,
): boolean {
  const raw = env.BRAIN_GRAPH_BOOST;
  if (raw === undefined) return false;
  const normalized = raw.trim().toLowerCase();
  return normalized === "1" || normalized === "true" || normalized === "on" || normalized === "yes";
}

