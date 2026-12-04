// GENERATED FILE -- do not edit.
// Source of truth: src/hooks-core/task-ledger.mjs. Regenerate with `npm run sync:hooks`.
/**
 * What task classification did, recorded so it can be judged (task-report.mjs).
 *
 * THREE QUESTIONS, THREE RECORDS, one append-only file in the user's
 * token-optimizer home (all repositories together, never sent anywhere):
 * - `classified` (prompt hook): which category the prompt got, from which
 *   signals, and which ARM the session is in.
 * - `settled` (Stop): the category the turn ended on after the tool calls had
 *   their say -- read from saved state, so a correction the merge rejected is
 *   never counted as one.
 * - `outcome` (the background transcript fold): what each prompt cost, so a
 *   category's cost can be compared between its two arms.
 *
 * THE HOLDOUT IS WHAT MAKES A COST A SAVING. A share of sessions -- the
 * injection holdout's knob and fraction, TOKEN_OPTIMIZER_INJECTION_HOLDOUT(
 * _FRACTION), default 10% -- is classified and recorded like every other but
 * runs on the UNKNOWN row: today's product before categories. Without it a
 * category's cost is a description; with it, it is a measured counterfactual.
 * The draw is salted apart from the injection holdout's own, so one session is
 * not silently the subject of both experiments at once.
 */

import { randomUUID } from 'node:crypto';
import { appendFileSync, closeSync, fstatSync, linkSync, mkdirSync, openSync, readFileSync, renameSync, statSync, unlinkSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { holdoutSettings, holdoutUnit } from './injection-holdout.mjs';

export const LEDGER_FILE = 'task-classes.jsonl';
/** Rotated to `${LEDGER_FILE}.1` past this size; a record is ~150 bytes. */
export const MAX_LEDGER_BYTES = 4 * 1024 * 1024;
/** Bumped when the record shape or the arm draw changes, so old rows are not mixed in. */
export const TASK_LEDGER_GENERATION = 1;

export const ARM_CLASSIFIED = 'classified';
export const ARM_HOLDOUT = 'holdout';

const home = (env) => env.TOKEN_OPTIMIZER_HOME || join(homedir(), '.token-optimizer');
export const ledgerPath = (env = process.env) => join(home(env), LEDGER_FILE);

/**
 * The session's arm. Deterministic in the session id, so every hook process of
 * one session agrees without sharing state. A session with no id, or with the
 * holdout switched off, is classified.
 */
export function taskArm(sessionId, env = process.env) {
  const settings = holdoutSettings(env);
  if (!settings.enabled || !sessionId) return ARM_CLASSIFIED;
  return holdoutUnit(String(sessionId), 'task-class') < settings.fraction ? ARM_HOLDOUT : ARM_CLASSIFIED;
}

/**
 * The signal NAMES a classification used, never their values: a large-input
 * signal carries a file path, and the ledger records what decided, not what
 * the user was working on.
 */
function signalNames(signals) {
  return Array.isArray(signals)
    ? [...new Set(signals.map((s) => String(s).replace(/(:large-input):[\s\S]*$/, '$1')))].slice(0, 8)
    : [];
}

/**
 * Past the cap the ledger is renamed to `.1`, replacing the previous one, and
 * appends start a new file. A RENAME, NOT A REWRITE: the old trim read the file
 * and wrote its newer half back, so a row another hook appended in between was
 * overwritten. A rename moves every row appended before it, and every later
 * append goes to the new file. One hook rotates at a time, and it checks the
 * size again under the lock, so a second rotation cannot push a fresh file over
 * the full `.1`.
 */
function rotateIfFull(path) {
  try {
    if (statSync(path).size <= MAX_LEDGER_BYTES) return;
  } catch {
    return; // No ledger yet.
  }
  const lock = `${path}.rotate`;
  try {
    closeSync(openSync(lock, 'wx', 0o600));
  } catch {
    // Another hook is rotating. A lock a killed hook left behind is cleared once stale.
    try {
      if (Date.now() - statSync(lock).mtimeMs > 10_000) unlinkSync(lock);
    } catch {
      // Released meanwhile.
    }
    return;
  }
  try {
    if (statSync(path).size > MAX_LEDGER_BYTES) renameSync(path, `${path}.1`);
  } catch {
    // Busy (a Windows reader holds it): the next record tries again.
  } finally {
    try {
      unlinkSync(lock);
    } catch {
      // Already gone.
    }
  }
}

/** Append one record. Best effort: telemetry must never cost a hook its answer. */
/** A measure older than this is taken to have died, and its lock is reclaimed. */
export const MEASURE_LOCK_STALE_MS = 10 * 60 * 1000;

/**
 * Runs one measure (read transcripts, append outcomes, write the checkpoint)
 * while no other measure for this ledger runs; null when one does. Two
 * overlapping measures of a growing transcript could otherwise append its
 * newer cost and then its older one, and the report keeps the last row.
 * The busy one skips: the next session start measures again.
 */
export function withMeasureLock(env, measure) {
  const lock = `${ledgerPath(env)}.measure`;
  const take = () => {
    const fd = openSync(lock, 'wx', 0o600);
    try {
      return fstatSync(fd);
    } finally {
      closeSync(fd);
    }
  };
  // Same file: a lock removed and created again in between is another file.
  const same = (a, b) => a.ino === b.ino && a.dev === b.dev && a.mtimeMs === b.mtimeMs;
  let mine;
  // A state directory that cannot be created is not contention: thrown, so the
  // caller's background catch keeps the hook alive and `busy` stays honest.
  mkdirSync(home(env), { recursive: true, mode: 0o700 });
  try {
    mine = take();
  } catch (error) {
    if (error?.code !== 'EEXIST') throw error;
    // RECLAIM ONLY THE LOCK SEEN STALE. Deleting by path could delete a lock
    // that another reclaimer created after this one looked, and both would
    // measure. The stale file is renamed away (atomic: one rename wins), and
    // the file that was moved is checked to be the one observed. A fresh lock
    // moved by mistake is put back with link, which fails if the path is
    // taken again, so no live lock is replaced.
    try {
      const seen = statSync(lock);
      if (Date.now() - seen.mtimeMs <= MEASURE_LOCK_STALE_MS) return null;
      const moved = `${lock}.${process.pid}.${randomUUID()}`;
      renameSync(lock, moved);
      const got = statSync(moved);
      if (!same(got, seen)) {
        try {
          linkSync(moved, lock);
        } finally {
          unlinkSync(moved);
        }
        return null;
      }
      unlinkSync(moved);
      mine = take();
    } catch {
      return null;
    }
  }
  try {
    return measure();
  } finally {
    // Only our own lock: after a reclaim the path may hold another measure's.
    try {
      if (same(statSync(lock), mine)) unlinkSync(lock);
    } catch {
      // Already gone.
    }
  }
}

/** Appends one ledger row; false when it could not be written. */
export function recordTaskEvent(event, env = process.env) {
  try {
    const path = ledgerPath(env);
    mkdirSync(home(env), { recursive: true, mode: 0o700 });
    rotateIfFull(path);
    appendFileSync(path, `${JSON.stringify({ g: TASK_LEDGER_GENERATION, at: Date.now(), ...event })}\n`, {
      mode: 0o600,
    });
    return true;
  } catch {
    // Lost: one record fewer of evidence.
    return false;
  }
}

export function recordClassified({ sessionId, gen, category, signals, client, arm }, env = process.env) {
  if (!sessionId || !gen) return;
  recordTaskEvent(
    { k: 'classified', s: String(sessionId), gen, c: category, arm, client: client || null, sig: signalNames(signals) },
    env
  );
}

export function recordSettled({ sessionId, taskClass }, env = process.env) {
  // gen 0 is a session no prompt hook classified: its category came from tool
  // calls alone (clients without a prompt hook). Recorded, so the mix of those
  // clients is visible in the raw ledger; the report's correction rate counts
  // only prompt-classified generations, since there is nothing to correct.
  if (!sessionId || !taskClass || typeof taskClass.category !== 'string') return;
  recordTaskEvent(
    {
      k: 'settled',
      s: String(sessionId),
      gen: taskClass.gen || 0,
      c: taskClass.category,
      src: taskClass.source,
      calls: taskClass.calls,
      arm: taskArm(sessionId, env),
    },
    env
  );
}

/**
 * One prompt's cost, from the fold. `at` is the prompt's transcript timestamp;
 * the report matches it to the classification made when the prompt arrived.
 */
/**
 * True when every outcome row was written. A caller that checkpoints a session
 * does so only then, so a failed append is retried; the report keeps one row
 * per prompt, so rows written twice by a retry are not counted twice.
 */
export function recordOutcomes(sessionId, segments, env = process.env, { measuredAt = 0 } = {}) {
  if (!sessionId || !Array.isArray(segments)) return false;
  let ok = true;
  for (const segment of segments) {
    if (!(segment.at > 0) || !(segment.costUnits >= 0)) continue;
    // `m`: the transcript version (its mtime) this cost was read from. The
    // report keeps the row with the newest `m` for a prompt, whatever order
    // rows were appended in, so two folds that overlap cannot leave an older
    // cost last.
    ok = recordTaskEvent(
      {
        k: 'outcome',
        s: String(sessionId),
        promptAt: segment.at,
        cu: Math.round(segment.costUnits),
        out: segment.outputTokens | 0,
        m: Number(measuredAt) || 0,
      },
      env
    ) && ok;
  }
  return ok;
}

/** Every record of the current generation, oldest first. */
export function readTaskEvents(env = process.env, { since = 0 } = {}) {
  // The rotated half first: it holds the older rows.
  let text = '';
  for (const path of [`${ledgerPath(env)}.1`, ledgerPath(env)]) {
    try {
      text += `${readFileSync(path, 'utf8')}\n`;
    } catch {
      // Not rotated yet, or no ledger at all.
    }
  }
  const rows = [];
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    try {
      const row = JSON.parse(line);
      if (row && row.g === TASK_LEDGER_GENERATION && (row.at || 0) >= since) rows.push(row);
    } catch {
      // A torn final line from a concurrent append.
    }
  }
  return rows;
}
