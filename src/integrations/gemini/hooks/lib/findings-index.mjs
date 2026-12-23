// GENERATED FILE -- do not edit.
// Source of truth: src/hooks-core/findings-index.mjs. Regenerate with `npm run sync:hooks`.
/**
 * The findings of a large graph log, without reading the whole log.
 *
 * Every shell call asks which findings apply to its command. The log is mostly
 * structure, with few findings in it, and each hook is its own process, so
 * nothing read is remembered. This keeps the findings beside
 * the log, together with how much of the log they cover: a reader takes them
 * from here and reads only what was appended since.
 *
 * THE LOG STAYS THE ONLY TRUTH. The index is used only while the log is the
 * same file and its bytes around the covered part are unchanged. Compaction
 * replaces the file, so it invalidates the index by itself. A missing, torn,
 * stale or foreign index means one full read, which also writes a new one.
 *
 * NO LOCK. Each writer renames its own complete temporary file into place, so a
 * reader sees one whole index or another. If an older one wins the race it
 * covers less of the log and costs a longer tail, never a wrong answer.
 */
import {
  closeSync, fstatSync, openSync, readFileSync, readSync, readdirSync,
  renameSync, statSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { createHash, randomBytes } from 'node:crypto';
import { dirname, join } from 'node:path';
import { withWriteLease } from './maintenance.mjs';

const INDEX_VERSION = 2;
/** Not `.jsonl`: a store merge appends the records of those files. */
export const INDEX_FILE = 'graph.findings.idx';
/** Below this a full read is cheaper than keeping a second file. */
export const INDEX_MIN_LOG_BYTES = 1024 * 1024;
/** An index this far behind the log is written again. */
export const INDEX_MAX_TAIL_BYTES = 256 * 1024;
/** How much of each end of the covered part is compared. */
const PROBE_BYTES = 4096;
/** A temporary file this old belongs to a writer that was killed. */
const ABANDONED_MS = 60_000;

const sha = (data) => createHash('sha256').update(data).digest('hex');

/** The bytes [from, to) of an open file; short if the file ends earlier. */
function slice(fd, from, to) {
  const buffer = Buffer.alloc(Math.max(0, to - from));
  let read = 0;
  while (read < buffer.length) {
    const n = readSync(fd, buffer, read, buffer.length - read, from + read);
    if (n === 0) break;
    read += n;
  }
  return buffer.subarray(0, read);
}

/** Identifies the covered part of the log by its first and last bytes. */
const probe = (fd, covered) =>
  sha(
    Buffer.concat([
      slice(fd, 0, Math.min(covered, PROBE_BYTES)),
      slice(fd, Math.max(0, covered - PROBE_BYTES), covered),
    ])
  );

// An interior edit followed by an append can leave both probes intact.
// Check the old prefix in bounded chunks on growth. Only the tail needs
// decoding and parsing. Reuse the hash when extending the index.
function hashPrefix(fd, covered) {
  const hash = createHash('sha256');
  const buffer = Buffer.allocUnsafe(Math.min(covered, INDEX_MAX_TAIL_BYTES));
  for (let offset = 0; offset < covered;) {
    const n = readSync(fd, buffer, 0, Math.min(buffer.length, covered - offset), offset);
    if (!n) return null;
    hash.update(buffer.subarray(0, n));
    offset += n;
  }
  return hash;
}

/** The index if it describes this open log, else null. */
function usable(dir, fd, stat, versions) {
  let text;
  try {
    text = readFileSync(join(dir, INDEX_FILE), 'utf8');
  } catch {
    return null;
  }
  try {
    const cut = text.indexOf('\n');
    const head = JSON.parse(text.slice(0, cut));
    const body = text.slice(cut + 1);
    const size = Number(stat.size);
    if (
      head.v !== INDEX_VERSION ||
      // Another release may read other record versions out of the same log.
      head.versions !== versions.join() ||
      head.ino !== String(stat.ino) ||
      !Number.isSafeInteger(head.covered) ||
      head.covered <= 0 ||
      head.covered > size ||
      // Same length but written since: edited in place, not appended to.
      (head.size === size && head.mtime !== String(stat.mtimeNs)) ||
      head.body !== sha(body) ||
      head.probe !== probe(fd, head.covered)
    )
      return null;
    const prefix = head.size === size ? null : hashPrefix(fd, head.covered);
    if (head.size !== size && prefix?.copy().digest('hex') !== head.prefix) return null;
    return { covered: head.covered, findings: JSON.parse(body), prefix };
  } catch {
    return null;
  }
}

/** Removes temporary files left by writers that were killed. */
function sweep(dir) {
  for (const name of readdirSync(dir)) {
    if (!name.startsWith(`${INDEX_FILE}.`)) continue;
    if (!/^\d+-[0-9a-f]{8}$/.test(name.slice(INDEX_FILE.length + 1))) continue;
    const path = join(dir, name);
    try {
      if (Date.now() - statSync(path).mtimeMs > ABANDONED_MS) unlinkSync(path);
    } catch {
      // Its writer finished, or another sweep took it.
    }
  }
}

function save(dir, head, findings) {
  const body = JSON.stringify(findings);
  const tmp = join(dir, `${INDEX_FILE}.${process.pid}-${randomBytes(4).toString('hex')}`);
  try {
    writeFileSync(tmp, `${JSON.stringify({ ...head, body: sha(body) })}\n${body}`, { mode: 0o600 });
    renameSync(tmp, join(dir, INDEX_FILE));
  } catch {
    // Read-only, or on Windows the index is open in a reader. The next call
    // that finds it missing or far behind tries again.
    try {
      unlinkSync(tmp);
    } catch {
      // Never written.
    }
  }
  sweep(dir);
}

/**
 * The finding nodes of the log at `path`, by id, exactly as folding the whole
 * log with `fold(text, nodes)` gives them. `versions` are the record versions
 * `fold` accepts.
 */
export function indexedFindings(path, fold, versions) {
  const dir = dirname(path);
  const nodes = new Map();
  // One descriptor for everything: a compaction during this call replaces the
  // path, and must not mix the old file with the new one.
  const fd = openSync(path, 'r');
  try {
    const stat = fstatSync(fd, { bigint: true });
    const size = Number(stat.size);
    if (size < INDEX_MIN_LOG_BYTES) {
      fold(slice(fd, 0, size).toString('utf8'), nodes);
      return nodes;
    }
    const index = usable(dir, fd, stat, versions);
    for (const node of index?.findings ?? []) nodes.set(node.id, node);
    const from = index?.covered ?? 0;
    const tail = slice(fd, from, size);
    // Whole lines only: another session may be in the middle of its append, so
    // the last line is read now but left for the next index.
    const whole = tail.lastIndexOf(10) + 1;
    fold(tail.toString('utf8', 0, whole), nodes);
    if (whole > 0 && (!index || whole > INDEX_MAX_TAIL_BYTES)) {
      const covered = from + whole;
      try {
        // Under a write lease, so a store being moved is left alone.
        withWriteLease(dir, () =>
          save(
            dir,
            {
              v: INDEX_VERSION,
              versions: versions.join(),
              ino: String(stat.ino),
              size,
              mtime: String(stat.mtimeNs),
              covered,
              probe: probe(fd, covered),
              prefix: (index?.prefix ?? createHash('sha256'))
                .update(tail.subarray(0, whole))
                .digest('hex'),
            },
            [...nodes.values()]
          )
        );
      } catch {
        // The index only saves time.
      }
    }
    fold(tail.toString('utf8', whole), nodes);
    return nodes;
  } finally {
    closeSync(fd);
  }
}
