import type { OrderValue, Range } from "@lastdb/app-sdk";

/**
 * A range of a field marked as an alternate key. `hash` is the field's value
 * (absent for a sorted field). `prefix`, `start` and `end` are typed values,
 * one for each `order_by` part from the left. `start` is included, `end` is not.
 */
export type ViaRange = { hash?: string; prefix?: OrderValue[]; start?: OrderValue[]; end?: OrderValue[] };

export function rangeSpec(
  hash: string,
  extra?: { prefix?: string; start?: string; end?: string },
): Range {
  // A range is hash alone, hash plus prefix, or hash plus start and end.
  // Prefix and bounds are different forms. An open bound is an empty string.
  if (typeof extra?.prefix === "string" && extra.prefix.length > 0) {
    return { kind: "prefix", hash, prefix: extra.prefix };
  }
  const start = typeof extra?.start === "string" ? extra.start : undefined;
  const end = typeof extra?.end === "string" ? extra.end : undefined;
  if ((start !== undefined && start.length > 0) || (end !== undefined && end.length > 0)) {
    return { kind: "bounds", hash, start: start ?? "", end: end ?? "" };
  }
  return { kind: "all", hash };
}

/** The range of a read through a marked field. Prefix and bounds are different forms. */
export function viaRangeSpec(range: ViaRange): Range {
  const selector = range.hash ? { hash: range.hash } : {};
  if (range.prefix?.length) return { kind: "field_prefix", ...selector, prefix: range.prefix };
  if (range.start?.length) {
    return { kind: "field_from", ...selector, start: range.start, ...(range.end?.length ? { end: range.end } : {}) };
  }
  if (range.end?.length) return { kind: "field_until", ...selector, end: range.end };
  return range.hash ? { kind: "all", hash: range.hash } : { kind: "sorted" };
}
