// GENERATED FILE -- do not edit.
// Source of truth: src/hooks-core/projects.mjs. Regenerate with `npm run sync:hooks`.
/**
 * Machine-local index of project graph stores.
 *
 * A graph is deliberately stored with the project whose files it describes.
 * That isolation is important for retrieval, but it also means a dashboard
 * cannot honestly describe machine-wide capture unless it knows which stores
 * exist. This registry is that missing directory. It is written by lifecycle
 * hooks and can be backfilled by the explicit discovery command.
 *
 * The browser never receives `root` or `graphDir`. Routes resolve an opaque
 * project id through this server-owned file, so restoring cross-project views
 * does not restore the old arbitrary-path query vulnerability.
 */

import {
  appendFileSync,
  chmodSync,
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { homedir } from 'node:os';
import { createHash } from 'node:crypto';
import { canonicalPath, isFsSafePath } from './paths.mjs';

export const PROJECT_REGISTRY_VERSION = 1;

export function projectRegistryPath() {
  return (
    process.env.TOKEN_OPTIMIZER_PROJECT_REGISTRY ||
    join(homedir(), '.token-optimizer', 'projects.jsonl')
  );
}

export function projectIdFor(root) {
  return `project-${createHash('sha256')
    .update(canonicalPath(root))
    .digest('hex')
    .slice(0, 16)}`;
}

function displayName(root) {
  return basename(root) || 'Unnamed project';
}

function acquire(path) {
  const lockPath = `${path}.lock`;
  try {
    mkdirSync(dirname(path), { recursive: true });
  } catch {
    return null;
  }

  for (let attempt = 0; attempt < 20; attempt += 1) {
    try {
      closeSync(openSync(lockPath, 'wx', 0o600));
      return lockPath;
    } catch {
      try {
        if (Date.now() - statSync(lockPath).mtimeMs > 5000) unlinkSync(lockPath);
      } catch {
        // The holder may have released it between open and stat; retry.
      }
    }
  }
  return null;
}

function release(lockPath) {
  if (!lockPath) return;
  try {
    unlinkSync(lockPath);
  } catch {
    // A killed process or cleanup race must not fail the hook.
  }
}

/**
 * What this process has already registered, so a repeat never rescans.
 *
 * `registerProject` runs on EVERY tool call and asked one question of the whole
 * registry: have I already registered this project, for this client, recently?
 * Answering it by folding the registry meant reading every record and running
 * TWO existsSync per record -- and the registry is append-only, so every project
 * ever touched made every future call slower.
 *
 * Measured with 4,033 records: a trivial `get_cached` call took 127ms, with a
 * leaf CPU profile attributing 48.8% to existsSync and 20.0% to the path
 * normaliser feeding it. Truncating the registry to 50 records took the same
 * call to 10ms. The cost was the scan, not the tool.
 *
 * A per-process Set answers the repeat case in memory. Bounded by the number of
 * distinct project+client pairs a single process touches, which is small --
 * unlike the registry, which is unbounded over time.
 */
const registeredThisProcess = new Map();


/** Below this the registry is never rewritten. */
const COMPACT_MIN_BYTES = 1024 * 1024;
/** The same observation is not appended again within this time. */
const REPEAT_OBSERVATION_MS = 60 * 60 * 1000;
/** How much of the end of the registry a new process checks for its own observation. */
const RECENT_TAIL_BYTES = 32 * 1024;
/** A checkout that is gone, and was last seen this long ago, leaves the registry. */
const MISSING_ROOT_MS = 30 * 24 * 60 * 60 * 1000;

const observationKey = (r) => `${r.id} ${r.graphDir} ${r.client}`;

/**
 * Whether the end of the registry already holds this observation, recently.
 *
 * EVERY HOOK IS A NEW PROCESS, so the in-memory answer below never helped one:
 * each tool call appended a row, and one machine reached 146,738 rows (32 MB)
 * for 2,722 distinct observations. A bounded look at the tail costs one small
 * read whatever the size of the file.
 */
function observedRecently(path, key, now) {
  let fd;
  try {
    fd = openSync(path, 'r');
    const { size } = statSync(path);
    const length = Math.min(size, RECENT_TAIL_BYTES);
    const buffer = Buffer.alloc(length);
    readSync(fd, buffer, 0, length, size - length);
    const lines = buffer.toString('utf8').split('\n');
    for (let i = lines.length - 1; i >= 0; i--) {
      try {
        const row = JSON.parse(lines[i]);
        if (now - row.at > REPEAT_OBSERVATION_MS) return false;
        if (observationKey(row) === key) return true;
      } catch {
        // A blank line, or the first line of the tail, cut in the middle.
      }
    }
  } catch {
    // No registry yet.
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
  return false;
}

/** The size the registry had after its last compaction, from its first line; 0 when it has none. */
function compactedSize(path) {
  let fd;
  try {
    fd = openSync(path, 'r');
    const buffer = Buffer.alloc(120);
    const read = readSync(fd, buffer, 0, buffer.length, 0);
    return Number(/^\{"compacted":(\d+)/.exec(buffer.toString('utf8', 0, read))?.[1]) || 0;
  } catch {
    return 0;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/**
 * Rewrites the registry with one row per observation, once most of it is
 * repeats. The caller holds the registry lock, which every writer takes, so no
 * append can fall between the read and the rename.
 *
 * `firstAt` keeps when an observation was first made; readers that predate it
 * use `at`. The first line carries no `v`, so every reader skips it.
 */
function compactRegistry(path, now) {
  let size;
  try {
    ({ size } = statSync(path));
  } catch {
    return;
  }
  if (size <= COMPACT_MIN_BYTES || size <= 2 * compactedSize(path)) return;
  const temporary = `${path}.${process.pid}.tmp`;
  try {
    const rows = new Map();
    for (const line of readFileSync(path, 'utf8').split('\n')) {
      if (!line) continue;
      let row;
      try {
        row = JSON.parse(line);
      } catch {
        continue;
      }
      if (row?.v !== PROJECT_REGISTRY_VERSION) continue;
      const key = observationKey(row);
      const firstAt = Math.min(
        ...[rows.get(key)?.firstAt, row.firstAt, row.at].filter(Number.isFinite)
      );
      rows.delete(key); // Newest last, as appends are.
      rows.set(key, { ...row, ...(Number.isFinite(firstAt) ? { firstAt } : {}) });
    }
    const kept = [...rows.values()].filter(
      (row) =>
        !(now - row.at > MISSING_ROOT_MS) ||
        !isFsSafePath(row.root) ||
        existsSync(row.root)
    );
    const body = kept.map((row) => `${JSON.stringify(row)}\n`).join('');
    writeFileSync(
      temporary,
      `{"compacted":${Buffer.byteLength(body)},"at":${now}}\n${body}`,
      { mode: 0o600 }
    );
    renameSync(temporary, path);
  } catch {
    // A reader holds it open (Windows) or the disk is full: the registry is
    // left as it was, and a later append tries again.
    try {
      unlinkSync(temporary);
    } catch {
      // Never written.
    }
  }
}

/**
 * Folds the append-only registry into one current entry per canonical project.
 * Malformed, stale-schema, and unsafe records are ignored rather than trusted.
 *
 * Unrooted Stop hooks also read this view. Each short-lived hook can append
 * another observation of the same checkout. Resolve each distinct path once
 * per scan, including missing roots, then reconsider it on the next scan.
 *
 * `since` keeps only what was observed at or after that time, and is applied
 * before any path is resolved: a hook that wants today's projects must not
 * stat every checkout the machine ever had.
 */
export function registeredProjects({ since = 0 } = {}) {
  const path = projectRegistryPath();
  const projects = new Map();
  const roots = new Map();
  const graphs = new Map();
  const discovered = new Map();
  if (!existsSync(path)) return [];

  try {
    for (const line of readFileSync(path, 'utf8').split('\n')) {
      if (!line) continue;
      let record;
      try {
        record = JSON.parse(line);
      } catch {
        continue;
      }
      if (record?.v !== PROJECT_REGISTRY_VERSION) continue;
      if (since && !(Number(record.at) >= since)) continue;
      if (!roots.has(record.root)) {
        if (!isFsSafePath(record.root)) continue;
        const root = canonicalPath(record.root);
        // Deleted worktrees remain in the append-only history.
        roots.set(record.root, existsSync(root) ? { root, id: projectIdFor(root) } : null);
      }
      const source = roots.get(record.root);
      if (!source || record.id !== source.id) continue;
      const { root, id } = source;
      if (!graphs.has(record.graphDir)) {
        if (!isFsSafePath(record.graphDir)) continue;
        graphs.set(record.graphDir, canonicalPath(record.graphDir));
      }
      const graphDir = graphs.get(record.graphDir);
      // Only discovery requires a graph file. A real client observation of
      // the same directory must still count before its first graph write.
      if (record.client === 'discovery') {
        if (!discovered.has(graphDir))
          discovered.set(graphDir, existsSync(join(graphDir, 'graph.jsonl')));
        if (!discovered.get(graphDir)) continue;
      }

      const previous = projects.get(id);
      projects.set(id, {
        id,
        name: String(record.name || displayName(root)).slice(0, 160),
        root,
        graphDir,
        firstSeenAt: Math.min(
          previous?.firstSeenAt || Infinity,
          record.firstAt || record.at || 0
        ),
        lastSeenAt: Math.max(previous?.lastSeenAt || 0, Number(record.at) || 0),
        clients: [
          ...new Set([
            ...(previous?.clients || []),
            ...(typeof record.client === 'string' && record.client
              ? [record.client.slice(0, 80)]
              : []),
          ]),
        ].sort(),
      });
    }
  } catch {
    return [];
  }

  return [...projects.values()].sort(
    (a, b) => b.lastSeenAt - a.lastSeenAt || a.name.localeCompare(b.name)
  );
}

/** Registers one VCS project without ever making a hook fail closed. */
export function registerProject({ root, graphDir, client = 'unknown', name } = {}) {
  if (!isFsSafePath(root) || !isFsSafePath(graphDir)) return null;
  try {
    const canonicalRoot = canonicalPath(root);
    const canonicalGraphDir = canonicalPath(graphDir);
    const isRepository = ['.git', '.hg', '.svn'].some((marker) =>
      existsSync(join(canonicalRoot, marker))
    );
    if (!isRepository) return null;
    const id = projectIdFor(canonicalRoot);
    const now = Date.now();

    // ANSWERED IN MEMORY, NOT BY RESCANNING THE REGISTRY.
    //
    // The question here is narrow -- "have I already appended this exact
    // project+graphDir+client?" -- and folding the entire append-only registry
    // to answer it made every tool call O(registry). See the note on
    // `registeredThisProcess` for the measurement.
    //
    // ACROSS PROCESSES the end of the file answers it (observedRecently), for
    // one small read, and compactRegistry removes the repeats that still get in.
    const clientName = String(client || 'unknown').slice(0, 80);
    const key = observationKey({ id, graphDir: canonicalGraphDir, client: clientName });
    const already = registeredThisProcess.get(key);
    if (already) return already;

    const entry = {
      id,
      name: String(name || displayName(canonicalRoot)).slice(0, 160),
      root: canonicalRoot,
      graphDir: canonicalGraphDir,
      firstSeenAt: now,
      lastSeenAt: now,
      clients: [clientName],
    };
    const path = projectRegistryPath();
    if (observedRecently(path, key, now)) {
      registeredThisProcess.set(key, entry);
      return entry;
    }
    const lockPath = acquire(path);
    if (!lockPath) return null;
    try {
      compactRegistry(path, now);
      appendFileSync(
        path,
        `${JSON.stringify({
          v: PROJECT_REGISTRY_VERSION,
          id,
          name: String(name || displayName(canonicalRoot)).slice(0, 160),
          root: canonicalRoot,
          graphDir: canonicalGraphDir,
          client: clientName,
          at: now,
        })}\n`,
        { mode: 0o600 }
      );
      try {
        chmodSync(path, 0o600);
      } catch {
        // Windows and some filesystems do not expose POSIX modes.
      }
    } finally {
      release(lockPath);
    }
    // Recorded only AFTER the append succeeded, so a failed write is retried
    // by the next call rather than being remembered as done.
    registeredThisProcess.set(key, entry);
    return entry;
  } catch {
    return null;
  }
}
