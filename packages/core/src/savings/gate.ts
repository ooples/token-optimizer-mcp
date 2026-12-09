/**
 * The savings gate's rule, separated from any one report's data model.
 *
 * AN ABSENT MEASUREMENT IS A FAILURE, NOT A PASS. A window with no measured
 * traffic has no percentage, and `0 >= 0` would let it through as a success.
 * Every check therefore carries the operations it was computed over, and a
 * check with none is reported as unmeasured and fails.
 *
 * A GATE THAT CHECKED NOTHING HAS NOT PASSED. `checks.every(...)` on an empty
 * list is true, and that is exactly the shape of the defect a gate exists to
 * catch: a CI job that reports success because no measurement reached it.
 *
 * READS NOTHING AND WRITES NOTHING. The caller decides what is measured (which
 * scopes, which window, which rows) and hands each figure in; this module only
 * decides whether a figure clears a bar.
 */

/** Why a check failed, from a fixed vocabulary a consumer can switch on. */
export const GATE_REASON = Object.freeze({
  Met: 'met',
  BelowTarget: 'below-target',
  NoTraffic: 'no-measured-traffic',
  NotRecorded: 'client-never-recorded',
} as const);

export type GateReason = (typeof GATE_REASON)[keyof typeof GATE_REASON];

/** A measured percentage and the operations behind it. */
export interface Measurement {
  readonly percent: number;
  readonly operations: number;
}

/** One check, over a caller-defined scope vocabulary. */
export interface MeasurementCheck<Scope extends string = string> {
  readonly scope: Scope;
  /** What a per-name check is about; null for a whole-scope check. */
  readonly name: string | null;
  readonly targetPercent: number;
  /** The measured percentage, or null when nothing was measured. */
  readonly measuredPercent: number | null;
  /** The operations the measurement is over -- the denominator of the claim. */
  readonly operations: number;
  readonly passed: boolean;
  readonly reason: GateReason;
}

/**
 * One check over a measured percentage and the operations behind it.
 *
 * `measured` null, or over zero operations, is unmeasured and FAILS with the
 * caller's `absent` reason; it never compares a zero against the target.
 */
export function checkMeasurement<Scope extends string>(
  scope: Scope,
  name: string | null,
  targetPercent: number,
  measured: Measurement | null,
  absent: GateReason
): MeasurementCheck<Scope> {
  if (measured === null || measured.operations === 0) {
    return {
      scope,
      name,
      targetPercent,
      measuredPercent: null,
      operations: measured === null ? 0 : measured.operations,
      passed: false,
      reason: absent,
    };
  }
  const passed = measured.percent >= targetPercent;
  return {
    scope,
    name,
    targetPercent,
    measuredPercent: measured.percent,
    operations: measured.operations,
    passed,
    reason: passed ? GATE_REASON.Met : GATE_REASON.BelowTarget,
  };
}

/** Whether every check passed AND there was at least one. */
export function gatePassed(
  checks: readonly { readonly passed: boolean }[]
): boolean {
  return checks.length > 0 && checks.every((one) => one.passed);
}
