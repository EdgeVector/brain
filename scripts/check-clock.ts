// CI-only preload for scripts/check-on-node.sh: freeze `new Date()` and `Date.now()` at BRAIN_CHECK_NOW.
// Brain stamps `updated_at` with the clock, so a frozen clock gives records the SAME update time
// (the case of PR 528) and records of known, different times (the case of PR 527). With no
// BRAIN_CHECK_NOW the real clock runs.
const frozen = Date.parse(process.env.BRAIN_CHECK_NOW ?? "");
if (Number.isFinite(frozen)) {
  const RealDate = Date;
  class FrozenDate extends RealDate {
    constructor(...args: unknown[]) {
      if (args.length === 0) super(frozen);
      else super(...(args as [number]));
    }
    static override now(): number {
      return frozen;
    }
  }
  globalThis.Date = FrozenDate as DateConstructor;
}
