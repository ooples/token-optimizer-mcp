// GENERATED FILE -- do not edit.
// Source of truth: src/hooks-core/bounded-log.mjs. Regenerate with `npm run sync:hooks`.
/**
 * Append-only JSONL logs that several processes write and that stay bounded.
 *
 * WHY ONE COPY. Every hook call is its own process, so each of these logs is
 * appended to by many writers at once. Some had a size cap, some had none
 * (metrics.jsonl reached 217 MB and evidence.jsonl 160 MB while their readers
 * only ever look at the last 2 MB), and one trimmed itself by rewriting the
 * file in place, which drops whatever another hook appended in between.
 *
 * A RENAME, NOT A REWRITE. Past the cap the file becomes `<file>.1`, replacing
 * the previous one, and appends start a new file. A rename moves every row
 * written before it and every later append goes to the new file, so no row is
 * lost to the rotation itself. At most two files exist, so the disk cost is
 * bounded by twice the cap (plus, once, a file that was oversized before this
 * existed).
 */
import {
  appendFileSync,
  closeSync,
  fstatSync,
  openSync,
  readSync,
  renameSync,
  statSync,
  unlinkSync,
} from 'node:fs';

/** A rotation lock older than this was left behind by a killed process. */
const STALE_LOCK_MS = 10_000;

/** Rotates `path` to `path.1` once it is over `maxBytes`. Never throws. */
export function rotateIfFull(path, maxBytes) {
  try {
    if (statSync(path).size <= maxBytes) return false;
  } catch {
    return false; // No log yet.
  }
  const lock = `${path}.rotate`;
  try {
    closeSync(openSync(lock, 'wx', 0o600));
  } catch {
    // Another hook is rotating. A lock a killed hook left behind is cleared,
    // and the next append rotates.
    try {
      if (Date.now() - statSync(lock).mtimeMs > STALE_LOCK_MS) unlinkSync(lock);
    } catch {
      // Released meanwhile.
    }
    return false;
  }
  try {
    // Checked again under the lock, so a second rotation cannot push a fresh
    // file over the full `.1`.
    if (statSync(path).size <= maxBytes) return false;
    renameSync(path, `${path}.1`);
    return true;
  } catch {
    // Busy (a Windows reader holds it): the next append tries again.
    return false;
  } finally {
    try {
      unlinkSync(lock);
    } catch {
      // Already gone.
    }
  }
}

/** Appends whole lines, rotating first when the log is full. Throws when the append fails. */
export function appendBounded(path, lines, { maxBytes, mode = 0o600 }) {
  rotateIfFull(path, maxBytes);
  appendFileSync(path, lines, { mode });
}

function tailOf(path, maxBytes) {
  let fd;
  try {
    fd = openSync(path, 'r');
    const stat = fstatSync(fd, { bigint: true });
    const size = Number(stat.size);
    const length = Math.min(size, maxBytes);
    const buffer = Buffer.allocUnsafe(length);
    let read = 0;
    while (read < length) {
      const n = readSync(fd, buffer, read, length - read, size - length + read);
      if (!n) break;
      read += n;
    }
    let text = buffer.subarray(0, read).toString('utf8');
    // The first line of a cut read is not a record.
    if (size > length) text = text.slice(text.indexOf('\n') + 1);
    return { text, size, truncated: size > length, file: `${stat.dev}:${stat.ino}` };
  } catch {
    return null;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/**
 * The newest `maxBytes` of the log, oldest first, reaching into the rotated
 * half when the live file is shorter than that: a reader must not find an
 * almost empty log just because it rotated a moment ago.
 *
 * A ROTATION BETWEEN THE TWO READS would hand back the same rows as both
 * halves: the file read as live is `.1` by then. The file identity tells, and
 * the pair is read again.
 *
 * @returns {{ text: string, size: number, truncated: boolean } | null} null when there is no log
 */
export function readBounded(path, maxBytes) {
  let live = null;
  let older = null;
  for (let attempt = 0; attempt < 3; attempt++) {
    live = tailOf(path, maxBytes);
    const room = maxBytes - (live?.size ?? 0);
    older = room > 0 ? tailOf(`${path}.1`, room) : null;
    if (!live || !older || live.file !== older.file) break;
    older = null;
  }
  if (!live && !older) return null;
  if (!older) {
    let rotated = false;
    if (live && !live.truncated) {
      try {
        rotated = statSync(`${path}.1`).size > 0;
      } catch {
        // Never rotated.
      }
    }
    return { text: live.text, size: live.size, truncated: live.truncated || rotated };
  }
  const head = older.text && !older.text.endsWith('\n') ? `${older.text}\n` : older.text;
  return {
    text: head + (live?.text ?? ''),
    size: older.size + (live?.size ?? 0),
    truncated: older.truncated || Boolean(live?.truncated),
  };
}
