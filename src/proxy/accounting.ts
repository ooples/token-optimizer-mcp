/**
 * Per-request token accounting: the proxy's JSONL ledger.
 *
 * The usage parsing and the record shape live in @ooples/token-optimizer-core
 * (accounting/accounting); this module adds the part that touches the disk.
 *
 * OFF UNLESS ASKED FOR. It writes a file, and a proxy that writes files nobody
 * requested is a proxy nobody should run. `TOKEN_OPTIMIZER_PROXY_ACCOUNTING`
 * names the path; absent, nothing here does anything.
 *
 * FAILS OPEN, ALWAYS. This is instrumentation. An optimizer that wedges the
 * agent is worse than one that saves nothing, and that goes double for a
 * measurement it was not asked to take.
 */

import { appendFileSync } from 'node:fs';
import type { AccountingRecord } from '@ooples/token-optimizer-core/accounting/accounting.js';
import { pruneProxyLedger } from '../savings/retention.js';

export * from '@ooples/token-optimizer-core/accounting/accounting.js';

/** The ledger path, or null when accounting was not asked for. */
export function accountingPath(
  env: NodeJS.ProcessEnv = process.env
): string | null {
  const raw = env.TOKEN_OPTIMIZER_PROXY_ACCOUNTING;
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : null;
}

/**
 * Appends one record. Swallows every failure by design -- see the file header.
 */
export function appendRecord(path: string, record: AccountingRecord): void {
  try {
    // SYNCHRONOUS ON PURPOSE, against `n/no-sync`, for the same reason the spill
    // is: a JSONL ledger is only usable if every line is whole and in order.
    // The async form is open/write/close per call, so two responses finishing
    // together can interleave -- and a torn line is not a slightly worse
    // measurement, it is a parse error in the middle of the data we are trying
    // to read. Append ordering under O_APPEND is also emulated on Windows,
    // which is the platform this rig runs on.
    //
    // The cost it is weighed against is small and off the critical path: this
    // runs once per request, after the response stream has already ended, and
    // only when someone explicitly asked for a ledger.
    // eslint-disable-next-line n/no-sync -- ledger lines must not interleave; see above
    appendFileSync(path, `${JSON.stringify(record)}\n`, 'utf8');
  } catch {
    // An unwritable ledger must not cost the agent its response.
  }
  maybePrune(path);
}

/**
 * How many appends pass between two prunes of the same ledger.
 *
 * AMORTISED, BECAUSE A PRUNE READS THE WHOLE FILE. Checking on every append
 * would turn a per-request constant into a per-request pass over the ledger,
 * which is exactly the cost the append above was written to avoid. At this
 * interval the read is spread thin enough to disappear, and the file can still
 * only overshoot its ceiling by the few hundred lines written in between --
 * which is why the ceiling is set well under any real limit rather than at it.
 */
const PRUNE_EVERY_APPENDS = 512;

/**
 * Appends since each ledger was last pruned. Keyed by path because one process
 * can be told to write more than one.
 */
const sinceLastPrune = new Map<string, number>();

/**
 * Folds whatever has aged out of the ledger, occasionally.
 *
 * IT RUNS HERE, IN THE WRITER, ON PURPOSE. The prune rewrites the file, so it
 * cannot run beside an append without the risk of losing the line that lands
 * mid-rewrite. The single writer is the one place where "no append is in
 * flight" is known rather than hoped for, and both are synchronous, so the
 * rewrite cannot interleave with the append that triggered it.
 *
 * THE FIRST APPEND ALWAYS CHECKS. A ledger that grew under an older build, or
 * under a proxy that only ever handled a handful of requests before exiting,
 * would otherwise never reach a counter-driven prune at all -- it would just
 * stay as big as it already was, forever.
 */
function maybePrune(path: string): void {
  const seen = sinceLastPrune.get(path);
  const next = (seen ?? 0) + 1;
  if (seen !== undefined && next < PRUNE_EVERY_APPENDS) {
    sinceLastPrune.set(path, next);
    return;
  }
  sinceLastPrune.set(path, 0);
  try {
    pruneProxyLedger(path);
  } catch {
    // A ledger that cannot be pruned is a ledger that grows, which is worth a
    // disk; it is not worth the agent's response, and it is not worth losing
    // the line we just wrote either. Swallowed for the same reason the append
    // above is -- see the file header.
  }
}
