// GENERATED FILE -- do not edit.
// Source of truth: src/hooks-core/atomic-write.mjs. Regenerate with `npm run sync:hooks`.
/**
 * Replacing a file that other processes read and write at the same time.
 *
 * One copy, for every JSON record the hooks keep: written in place, a record a
 * full disk or a killed process cut short is read back as damaged for good.
 */
import { renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';

/**
 * Sleeps synchronously.
 *
 * These hooks are single-shot processes that must reach a decision before they
 * return, so there is no event loop to yield to and nothing to await. Atomics
 * on a throwaway SharedArrayBuffer is the standard way to block a worker for a
 * bounded time without burning the CPU.
 */
export function sleepSync(ms) {
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  } catch {
    // SharedArrayBuffer unavailable under some policies. The caller still makes
    // progress; it simply retries sooner.
  }
}

/** Rename errors Windows raises, briefly, while another process has the target open. */
const TRANSIENT_RENAME_CODES = new Set(['EPERM', 'EBUSY', 'EACCES']);

/**
 * Writes `text` to `target` through a temporary file and a rename, so a reader never sees a half-written file.
 *
 * WHY THE RETRY AND THE CLEANUP. Readers of a state file take no lock, and on Windows a rename onto a file another
 * process has open fails with EPERM / EBUSY / EACCES until that reader closes it -- a few milliseconds. The callers
 * swallow every error (state is an optimization), so one failed rename silently DROPPED that write, and its
 * `<state>.json.<pid>.*.tmp` stayed on disk for good: sixteen of them had accumulated over two days in one state
 * directory. A transient refusal is now retried with a short backoff, and the temporary file is removed on every
 * exit path, so a write that still fails leaves nothing behind and is reported to the caller by its throw.
 *
 * @param {string} target the file to replace.
 * @param {string} text its new contents.
 * @param {{ rename?: (from: string, to: string) => void, attempts?: number }} [io] test seam; defaults to fs.
 */
export function writeAtomically(target, text, { rename = renameSync, attempts = 5 } = {}) {
  const temporary = `${target}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  try {
    writeFileSync(temporary, text, { mode: 0o600 });
    for (let attempt = 1; ; attempt++) {
      try {
        rename(temporary, target);
        return;
      } catch (error) {
        if (attempt >= attempts || !TRANSIENT_RENAME_CODES.has(error?.code)) throw error;
        sleepSync(5 * attempt);
      }
    }
  } finally {
    try {
      unlinkSync(temporary);
    } catch {
      // Renamed onto the target, or never written: nothing to remove.
    }
  }
}
