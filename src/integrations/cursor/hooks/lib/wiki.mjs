// GENERATED FILE -- do not edit.
// Source of truth: src/hooks-core/wiki.mjs. Regenerate with `npm run sync:hooks`.
/**
 * The wiki graph store. Phase 1: skeleton, structural only.
 *
 * See docs/WIKI_GRAPH.md for the design. This file is the persistence layer and
 * nothing else -- no semantics, no model calls, no injection. That split is
 * deliberate: the structural layer is free and cannot be wrong, so it should be
 * provable on its own before anything that costs tokens is built on top.
 *
 * APPEND-ONLY, AND WHY. Sessions run concurrently -- several agents in several
 * terminals against one repository is normal. A read-modify-write store loses
 * writes under that, silently, and a knowledge graph that silently drops
 * findings is worse than none. Appending a line is atomic enough for this
 * purpose on every platform we target, and the whole graph is a fold over the
 * log, so it can always be rebuilt from scratch.
 */

import {
  appendFileSync, readFileSync, existsSync, mkdirSync, chmodSync,
  openSync, closeSync, unlinkSync, statSync, fstatSync, readSync, writeFileSync, renameSync,
} from 'node:fs';
import { join, dirname } from 'node:path';
import { homedir } from 'node:os';
import { createHash } from 'node:crypto';
import { canonicalPath, isFsSafePath } from './paths.mjs';
import { flagOn } from './flags.mjs';
import { ignoreSelf } from './ignore-self.mjs';
import { languageOf } from './symbols.mjs';
import { anchoredFindings, indexedView } from './findings-index.mjs';
import { accepted, persisted, queued, rejected, withRids } from './store-write.mjs';
import { projectStore, spool, storeRelative, withWriteLease } from './maintenance.mjs';

/**
 * Schema version stamped on every record.
 *
 * THIS PACKAGE IS RELEASED. It ships on npm, so every graph on disk is user
 * data. An earlier version of this comment claimed nothing had been released
 * and used that to justify having no migration path at all -- and the reader
 * below compared for EQUALITY, so the first bump would have discarded every
 * existing graph in silence. That justification is gone and so is the equality:
 * `SUPPORTED_VERSIONS` is the range this reader accepts, and `upcast` is where a
 * shape change is absorbed in memory.
 *
 * A bump here is taken only when a record's SHAPE actually changes, and it comes
 * with a new `upcast` step and an entry in `SUPPORTED_VERSIONS` in the same
 * change. Adding a field that older readers can ignore is not a shape change.
 */
export const GRAPH_VERSION = 1;

/**
 * Versions this reader accepts, oldest first.
 *
 * A RANGE, NOT AN EQUALITY. The equality check this replaces would have
 * discarded every existing graph the moment anyone bumped the version -- and the
 * header once justified that with "nothing has been released", which stopped
 * being true at v5.7.0 on npm.
 *
 * Nothing on disk is ever rewritten to migrate: `upcast` runs in memory during
 * the fold, so there is no migration pass to fail halfway and no race with the
 * concurrent sessions this store is designed for. A mixed-version log is safe
 * precisely because the original records are never mutated, and the existing
 * compaction retires old ones naturally as it rewrites snapshots.
 */
export const SUPPORTED_VERSIONS = [1];

/**
 * Brings one record up to the current version. Pure, and one step per version.
 *
 * Identity today because GRAPH_VERSION is 1 and no shape has changed. It exists
 * now so the first change that DOES need it has somewhere to go other than an
 * equality check that silently deletes user data.
 *
 * CONTRACT for the first non-identity step:
 *  - It must be IDEMPOTENT. `upcast(upcast(r))` must equal `upcast(r)`, because
 *    compaction upcasts a record to key it and `load` upcasts the same record
 *    again on every subsequent read. A step that is not idempotent applies twice
 *    to anything compaction has touched.
 *  - It must NOT be relied on to restamp `v`. Nothing in this file writes an
 *    upcast record back to disk under a version it did not come from; the
 *    version stamp on disk is always the one that wrote the bytes. See the
 *    per-branch comments in `compactIfWasteful`.
 */
export function upcast(record) {
  return record;
}

/**
 * True when this reader can interpret the record at all.
 *
 * `versions` is a PARAMETER so the range semantics are testable independently of
 * today's constants. With `SUPPORTED_VERSIONS = [1]` and `GRAPH_VERSION = 1` a
 * range check and the old equality check are extensionally identical, so a test
 * pinned to the live constants cannot tell them apart -- and cannot fail if
 * someone reverts this to an equality. Exercised against `[1, 2]`, it can.
 */
export function readable(record, versions = SUPPORTED_VERSIONS) {
  const version = record.v ?? 0;
  // Forward-incompatible records are skipped: a v-from-the-future was written by
  // a newer client and we cannot know its shape. Ignoring the future is safe for
  // a READER -- but see `compactIfWasteful`, where "ignore" would mean "delete",
  // because compaction rewrites the files it reads.
  return versions.includes(version);
}

/** Node kinds. `file` and `symbol` are first-class so staleness can propagate. */
export const NODE_KINDS = ['file', 'symbol', 'task', 'finding'];

/**
 * `contradicts` is an edge rather than an overwrite on purpose: when a belief
 * changes, the graph should record THAT it changed and why, not quietly present
 * the new one as though it had always been true.
 */
export const EDGE_KINDS = [
  'derived_from', 'contains', 'imports', 'calls',
  'supersedes', 'contradicts', 'answers',
  // Weak, behaviour-derived: files worked on together. This is what gives
  // traversal-only retrieval a semantic neighbourhood without an embedding model.
  'related',
];

/** Resolves the graph directory for a project. Configurable, per the design. */
export function wikiDir(cwd) {
  // Through projectStore: a migrated store is followed to where it moved (#542).
  return process.env.TOKEN_OPTIMIZER_WIKI_DIR || join(projectStore(cwd || process.cwd()), 'wiki');
}

/**
 * The one graph that is NOT per project.
 *
 * Every graph above is keyed on the project a file belongs to, which is right for
 * a claim about that file and wrong for a claim about the tools. Measured across
 * five repositories in one session: structural capture worked everywhere (31, 30
 * and 12 capture events in three fresh checkouts) and all 35 live lessons sat in
 * ONE project's graph. A lesson learned in one repo -- "run `npm test`, not `npx
 * jest`", "capture the exit code before piping" -- could never be served in
 * another, so the same mistake stayed available to be made again in every other
 * checkout on the machine.
 *
 * This tier holds only lessons that do not depend on any repository's contents
 * (SHAREABLE_TYPES in harvest-write.mjs). It is per MACHINE and per USER,
 * deliberately: it follows the person who learned the lesson.
 */
export function sharedDir() {
  return (
    process.env.TOKEN_OPTIMIZER_SHARED_DIR ||
    join(homedir(), '.token-optimizer', 'wiki')
  );
}

/**
 * Where a claim about a file that belongs to NO repository is kept.
 *
 * The fallback used to be the caller's cwd, and cwd is a property of how the
 * process was launched rather than of the file. Reproduced: the same file, in a
 * tree with no VCS marker anywhere above it, resolved to `<plugin>` when the
 * client started at the plugin root and to `<plugin>/mcp` when it started one
 * level down -- 185 nodes in one graph and 284 in the other, neither able to
 * serve the other, and the briefing only ever reads one. Every directory a
 * session visits becomes another shard, so the fragmentation is unbounded.
 *
 * Deliberately NOT sharedDir(). That tier is for lessons that hold anywhere
 * (SHAREABLE_TYPES); a claim about one unrooted file is not one, and mixing them
 * would leak file-specific noise into every project's briefing.
 */
export function unrootedRoot() {
  return (
    process.env.TOKEN_OPTIMIZER_UNROOTED_DIR ||
    join(homedir(), '.token-optimizer', 'unrooted')
  );
}


/**
 * Is this project's graph ALSO the shared one?
 *
 * Both are redirectable by environment variable, and the suite points them at one
 * scratch directory more often than not. Promoting into a store that is already
 * the source would duplicate every finding and then serve it twice, so every
 * caller checks this first.
 */
export function isSharedDir(dir) {
  try {
    const here = canonicalPath(dir);
    // BOTH MACHINE-LEVEL GRAPHS, and the second one was missing. `unrootedRoot` is where every
    // file with no repository above it lands, from every project on the machine, so its graph holds
    // `project` claims about trees that have nothing to do with each other. Answering "not shared"
    // for it meant those claims were injected under the heading "Already established in this
    // project" into whatever session happened to resolve there -- the exact failure this function
    // exists to prevent, and measured at 69% wrong-project advice on a real graph.
    //
    // Observed directly: a request from a directory with no VCS marker was served three `project`
    // findings belonging to a different repository, with sharedGraph reported as false.
    //
    // COMPUTED WITHOUT wikiDir(), and that mattered: wikiDir() returns TOKEN_OPTIMIZER_WIKI_DIR
    // whenever it is set, so `wikiDir(unrootedRoot())` collapsed to whatever the caller had
    // overridden it to and this function then answered "shared" for every graph. Two suites caught
    // it immediately -- a per-project graph lost its own findings.
    const unrootedGraph = join(unrootedRoot(), '.token-optimizer', 'wiki');
    return (
      here === canonicalPath(sharedDir()) || here === canonicalPath(unrootedGraph)
    );
  } catch {
    return false;
  }
}


/**
 * The project a FILE belongs to, which is not always the session's project.
 *
 * `wikiDir(cwd)` keys the graph on where the client happens to be running. That
 * is wrong the moment a session touches a second repository -- the findings
 * land in the wrong project's graph, or in none, and the per-project promise
 * quietly breaks. Observed live: work in another checkout recorded nothing.
 *
 * Walks up for a repository marker. When there is none the answer must still
 * depend only on the FILE, so it goes to one stable machine-level graph rather
 * than to wherever the caller happened to be -- see unrootedRoot.
 */
export function projectRootFor(filePath, fallback) {
  // This walks UP the path calling existsSync at every level, so one character
  // that aborts libuv would do it up to forty times over. Refused before the
  // first stat rather than defended at each one.
  if (!isFsSafePath(filePath)) return fallback ? canonicalPath(fallback) : null;
  // VCS markers ONLY, and the whole tree is walked before falling back.
  //
  // `package.json` was in this list and it is the wrong marker: in a monorepo
  // every workspace has one, so a file under packages/foo routed to that
  // package instead of the repository, splitting one project's graph into as
  // many graphs as it has manifests. A repository marker has to be something
  // only the repository root has.
  //
  // `.git` is matched whether it is a directory or a FILE, because a submodule
  // and a `git worktree` checkout both write a `.git` file pointing elsewhere --
  // and those are exactly the layouts where getting the root wrong is easiest.
  const MARKERS = ['.git', '.hg', '.svn'];

  let dir = dirname(canonicalPath(filePath));
  // Bounded so a pathological path on a deep filesystem cannot turn one hook
  // call into an unbounded walk.
  for (let depth = 0; depth < 40 && dir; depth += 1) {
    for (const marker of MARKERS) {
      if (existsSync(join(dir, marker))) return dir;
    }
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  // No repository anywhere up the tree. `fallback` is deliberately NOT used here:
  // it is the caller's cwd, which changes as a session moves between directories,
  // so using it files the same file into a different graph on different runs.
  return unrootedRoot();
}

const logPath = (dir) => join(dir, 'graph.jsonl');

/**
 * Stable id for a node, so the same file seen twice is one node, not two.
 *
 * SHA-256 rather than SHA-1. These digests are identifiers, not signatures, so
 * collision resistance is not load-bearing -- but static analysis flags SHA-1 as
 * a broken algorithm wherever it touches session-derived input, and arguing
 * about intent in a security review costs more than using the stronger hash.
 * The digest is truncated either way, so nothing gets larger.
 */
export function nodeId(kind, key) {
  return `${kind}:${createHash('sha256').update(canonicalKey(kind, key)).digest('hex').slice(0, 16)}`;
}

/**
 * The canonical form of a node key.
 *
 * Path canonicalisation lives HERE, in the identity function, rather than at
 * each call site. Doing it at call sites left `nodeId('file', rawPath)` correct
 * only if the caller remembered -- and a caller that forgot produced a second
 * node for a file that already existed, splitting its findings silently. There
 * is no way to misuse it from here: `C:\x`, `/c/x` and `C:/x` are one node
 * because they are one file.
 */
export function canonicalKey(kind, key) {
  const raw = String(key);
  if (kind === 'file') return canonicalPath(raw);
  if (kind === 'symbol') {
    const hash = raw.indexOf('#');
    return hash === -1 ? canonicalPath(raw) : `${canonicalPath(raw.slice(0, hash))}#${raw.slice(hash + 1)}`;
  }
  return raw;
}

/**
 * Content hash of a file, or null when unreadable. Drives staleness in P2.
 *
 * `text` lets a caller that already holds the contents hash them without a
 * second read from disk -- the hook touches every file on the critical path of
 * an allowed tool call, so one avoidable read per file is one too many.
 */
export function contentHash(path, text) {
  // Checked BEFORE the read, because an unsafe path aborts the process instead
  // of throwing and there would be nothing for the catch below to handle.
  // `text` supplied means no read happens, so the path is only a key then.
  if (text === undefined && !isFsSafePath(path)) return null;
  try {
    return createHash('sha256')
      .update(text === undefined ? readFileSync(path) : text)
      .digest('hex')
      .slice(0, 16);
  } catch {
    return null;
  }
}

/**
 * Appends one record under an exclusive lock.
 *
 * APPEND IS NOT ATOMIC ENOUGH TO RELY ON. POSIX guarantees atomicity only up to
 * PIPE_BUF (often 4 KB), and Windows gives no such guarantee at all -- while a
 * single record here can carry a 256 KB file snapshot. Two concurrent hook
 * processes can therefore interleave mid-line and corrupt both records.
 *
 * `load` already skips unparseable lines, so corruption costs a record rather
 * than the graph, but "we tolerate it" is a weaker property than "it does not
 * happen". The lock is the same bounded, stale-tolerant one the session state
 * uses: if it cannot be taken quickly the write proceeds anyway, because a
 * stale lock from a killed process must never stop the graph being written.
 */
function withLock(dir, write) {
  const lockPath = join(dir, '.graph.lock');
  let held = false;

  for (let attempt = 0; attempt < 20; attempt++) {
    try {
      closeSync(openSync(lockPath, 'wx', 0o600));
      held = true;
      break;
    } catch {
      try {
        if (Date.now() - statSync(lockPath).mtimeMs > 5000) unlinkSync(lockPath);
      } catch {
        // Raced with the holder releasing it; retry.
      }
    }
  }

  try {
    write(held);
  } finally {
    if (held) {
      try {
        unlinkSync(lockPath);
      } catch {
        // Already released.
      }
    }
  }
}

/**
 * The log is append-only, and nothing was ever reclaiming it.
 *
 * MEASURED on this repository's own graph: 206.6 MB, 41,810 records, 6,125
 * unique ids. 85.4% of every record in the file was superseded by a later one,
 * and 97.5 MB was reclaimable. `load()` parses the whole thing on EVERY hook
 * invocation -- so every tool call paid 1.2-1.6 seconds, against a 118 ms
 * median when the graph is small.
 *
 * That is the optimizer becoming its own cost, in latency instead of tokens.
 * It also surfaced as a flaky test: a 20 s spawn budget that a loaded machine
 * could exceed, which is the sort of failure that gets re-run rather than read.
 *
 * AMORTISED TRIGGER, not a size threshold. A fixed cap would compact on every
 * append once the live set alone exceeded it -- here the live set is 109 MB, so
 * any cap below that would rewrite the file continuously. Instead the size
 * after each compaction is recorded, and the next one waits until the file has
 * doubled again: each compaction therefore does at least as much good as the
 * work it costs, and the amortised cost per append stays constant.
 */
// READ PER CALL, not once at module load -- the same rule the holdout
// fraction already follows in metrics.mjs. Reading it once meant a process
// started before a config change honoured the old value forever, and it also
// made the setting untestable: a suite that sets the variable in `beforeEach`
// runs after the import, so the module had already captured the default.
const compactFloorBytes = () =>
  Number(process.env.TOKEN_OPTIMIZER_GRAPH_COMPACT_BYTES) || 8_000_000;
/**
 * Largest number of regenerable structure nodes a graph may keep.
 *
 * A real project graph here holds 4,687 nodes; the unrooted fallback had
 * grown to 193,592 because nothing ever bounded it. Structure is rebuilt the
 * next time a file is touched, so evicting the oldest costs a re-scan and
 * nothing else.
 */
const maxStructureNodes = () => {
  // VALIDATED, NOT JUST DEFAULTED. `|| 20_000` already caught NaN and zero
  // because both are falsy, which made it look complete -- and it let through
  // the two values that are actively destructive. A NEGATIVE cap makes
  // `keepStructure` zero, so compaction evicts every evictable node and the
  // graph is emptied. `Infinity` makes `nodes.size > cap` permanently false, so
  // eviction never runs and the cap silently does not exist. A fractional value
  // slices at a non-integer index.
  const raw = Number(process.env.TOKEN_OPTIMIZER_GRAPH_MAX_NODES);
  if (!Number.isFinite(raw) || raw < 1) return 20_000;
  return Math.floor(raw);
};

const markerPath = (dir) => join(dir, 'graph.compact.json');

/** Cheap enough to test on every line, which is the point. */
/**
 * Snapshots live in their own file.
 *
 * Skipping them during the parse was only half the win: `load()` still READ
 * all 23 MB to find the lines it was skipping. Measured, 137 ms -> 99 ms from
 * the skip alone. A separate file means those bytes are never touched unless a
 * caller asks for them, which two call sites out of many do.
 */
const snapshotsPath = (dir) => join(dir, 'snapshots.jsonl');

/** Finding types whose evidence is a diff, and so need the snapshot kept. */
const SNAPSHOT_DEPENDENT = new Set(['finding', 'map']);

/** Read per call, for the reason documented on the compaction floor above. */
const snapshotBudgetBytes = () =>
  Number(process.env.TOKEN_OPTIMIZER_GRAPH_SNAPSHOT_BYTES) || 8_000_000;

function compactionBaseline(dir) {
  try {
    const raw = JSON.parse(readFileSync(markerPath(dir), 'utf8'));
    const n = Number(raw.sizeAfter);
    // CAPPED, because this baseline is what the last compaction achieved and
    // the trigger is a multiple of it. Uncapped it ratchets: a graph that
    // compacted to 87MB sets the bar to 87MB and never fires again below
    // 174MB, which is how the unrooted graph reached 392,563 lines.
    const ceiling = compactFloorBytes() * 4;
    return Number.isFinite(n) && n > 0
      ? Math.min(n, ceiling)
      : compactFloorBytes();
  } catch {
    return compactFloorBytes();
  }
}

/**
 * Rewrites the log keeping only the surviving version of each record.
 *
 * CALLED INSIDE THE LOCK, so no writer can append between the read and the
 * rename. Written to a temporary file and renamed, which is atomic on the same
 * volume: a crash mid-compaction leaves the original log untouched rather than
 * a half-written graph.
 */
function compactIfWasteful(dir) {
  if (!isWasteful(dir)) return;
  // A LOCK OF ITS OWN as well: the graph lock counts as abandoned after 5 s,
  // and compacting a large store on a busy machine takes longer than that.
  const claim = join(dir, '.compact.lock');
  if (!claimCompaction(claim)) return;
  try {
    // Asked again: another hook may have compacted since.
    if (isWasteful(dir)) compact(dir);
  } finally {
    try {
      unlinkSync(claim);
    } catch {
      // Already released.
    }
  }
}

function isWasteful(dir) {
  // BOTH FILES. Once snapshots moved to their own log the graph itself stopped
  // growing, so a trigger watching only it would never fire again -- while the
  // sidecar, which holds the bulk, grew without bound. The waste is the pair.
  const size = sizeOf(logPath(dir)) + sizeOf(snapshotsPath(dir));
  return size >= compactFloorBytes() && size >= compactionBaseline(dir) * 2;
}

function compact(dir) {
  const path = logPath(dir);
  try {
    const nodes = new Map();
    const edges = new Map();
    const snaps = new Map();
    // Classification only -- never serialised. The raw line is what gets
    // written back, exactly as the surrounding code requires.
    const nodeMeta = new Map();
    const edgeMeta = new Map();
    // KEPT VERBATIM THROUGH THE REBUILD, exactly as the main log keeps what it
    // cannot parse. These lines are not evictable by the snapshot budget below
    // because their size cannot be attributed to an id we understand -- and
    // preserving bytes we may not need is strictly better than deleting bytes a
    // newer client does. They stop accumulating as soon as the client that
    // wrote them compacts, since it can read and dedupe them.
    const sidecarSize = sizeOf(snapshotsPath(dir));
    const sidecar = readSnapshots(dir);
    const rawSnaps = sidecar.unreadable;
    for (const rec of sidecar.records) {
      if (typeof rec.snapshot === 'string' && rec.snapshot) {
        // `v` IS CARRIED, not restamped. Writing GRAPH_VERSION over a record
        // from another version mislabels bytes this reader did not produce, and
        // the label is the only thing a future reader has to go on.
        snaps.set(rec.id, { at: rec.at || 0, snapshot: rec.snapshot, v: rec.v ?? GRAPH_VERSION });
      }
    }
    const log = readFileSync(path);
    for (const line of log.toString('utf8').split('\n')) {
      if (!line) continue;
      let record;
      try {
        record = JSON.parse(line);
      } catch {
        continue;
      }
      // A record this reader cannot interpret is KEPT VERBATIM rather than
      // reinterpreted. load() skips it, but discarding it here would make
      // compaction a silent migration that deletes data a future version might
      // understand. THE RANGE MATTERS HERE TOO: with an equality check, a bump
      // would have parked every existing v1 record in `raw`, undeduplicated, so
      // compaction would stop reclaiming anything and inline snapshots would
      // never migrate out -- the same loss by a second route.
      if (!readable(record)) {
        edges.set('raw:' + edges.size, line);
        continue;
      }
      // TWO OBJECTS, ON PURPOSE. `record` is exactly what the bytes on disk say;
      // `view` is the in-memory current-shape reading of it, used only to KEY and
      // CLASSIFY. Nothing derived from `view` is ever serialized, because
      // compaction reclaims superseded records -- it does not migrate surviving
      // ones -- so every version stamp it writes is the one that wrote the bytes.
      //
      // An earlier revision of this comment claimed "the ORIGINAL line is written
      // back" for the whole block. That was FALSE for the inline-snapshot branch,
      // which re-serializes. It re-serialized the upcast object while carrying
      // the old `v`, so the first non-identity `upcast` would have written
      // new-shape bytes under an old label and every later `load` would have
      // upcast them a second time. Hence: strip from `record`, never from `view`.
      const view = upcast(record);
      if (view.t === 'n') {
        // MIGRATION. Graphs written before snapshots were split still carry
        // them inline, and those are exactly the graphs that are slow. Moving
        // them out here means one compaction fixes an existing install.
        //
        // THE ONLY RE-SERIALIZING BRANCH in this loop. It writes the original
        // record minus its snapshot, so the surviving bytes keep their own shape
        // and their own `v`, and the snapshot moved to the sidecar carries the
        // same `v` as the node it came out of.
        if (typeof record.snapshot === 'string' && record.snapshot) {
          const { snapshot, ...rest } = record;
          nodes.set(view.id, JSON.stringify(rest));
          nodeMeta.set(view.id, { kind: view.kind, at: view.at || 0 });
          snaps.set(view.id, { at: record.at || 0, snapshot, v: record.v ?? GRAPH_VERSION });
        } else {
          nodes.set(view.id, line);
          nodeMeta.set(view.id, { kind: view.kind, at: view.at || 0 });
        }
      } else if (view.t === 's') {
        if (typeof record.snapshot === 'string' && record.snapshot) {
          snaps.set(view.id, { at: record.at || 0, snapshot: record.snapshot, v: record.v ?? GRAPH_VERSION });
        }
      } else if (view.t === 'e') {
        const key = `${view.from}|${view.edge}|${view.to}`;
        edges.set(key, line);
        edgeMeta.set(key, { from: view.from, to: view.to });
      }
      else edges.set('raw:' + edges.size, line);
    }

    // SNAPSHOTS ARE BOUNDED, and they are the whole file.
    //
    // MEASURED after compaction on this repository: 109.5 MB, of which `file`
    // records are 105.3 MB. The raw snapshot text is 34.8 MB; JSON escaping
    // triples it. Compaction alone cannot touch this, because every one of
    // those records is live.
    //
    // A snapshot earns its place two ways: it lets a content-dependent finding
    // show what changed, and it lets a re-read be answered with a diff instead
    // of the file. The first is rare and identifiable -- 1 of 1,020 file nodes
    // on this graph had such a finding anchored. The second only pays while the
    // snapshot is recent: against a weeks-old snapshot the diff approaches the
    // size of the file and the caller rejects it anyway.
    //
    // So: keep every snapshot something depends on, then keep the newest until
    // the budget runs out, and drop the rest. The NODE always survives -- only
    // the snapshot field goes, so hashes, staleness and traversal are
    // unaffected and a dropped snapshot degrades to the ordinary redirect.
    const needed = new Set();
    for (const line of edges.values()) {
      let e;
      try {
        e = JSON.parse(line);
      } catch {
        continue;
      }
      if (e.t !== 'e' || e.edge !== 'derived_from') continue;
      const from = nodes.get(e.from);
      if (!from) continue;
      let f;
      try {
        f = JSON.parse(from);
      } catch {
        continue;
      }
      if (f.kind === 'finding' && SNAPSHOT_DEPENDENT.has(f.type || 'finding')) needed.add(e.to);
    }


    // EDGES BEFORE NODES, matching putNodeWithEdges: a torn write can then only
    // lose a finding, never leave one anchored to nothing.
    // EVICTION, so compaction can reclaim a graph of distinct records rather
    // than only superseded ones. Findings and their anchors are never
    // evicted; structure is regenerated the next time a file is touched.
    const anchored = new Set();
    for (const [id, meta] of nodeMeta) {
      if (meta.kind === "finding") anchored.add(id);
    }
    // THE FULL CLOSURE, not one insertion-ordered pass. A single sweep makes
    // retention depend on the order edges happen to sit in `edgeMeta`: if an
    // edge A->B is visited before whatever made A anchored, B is never marked,
    // and compaction then evicts a node that a finding transitively reaches --
    // deleting its incident edge with it.
    //
    // WORKLIST, NOT REPEATED SWEEPS. Re-scanning every edge until nothing
    // changes is correct but quadratic: a chain recorded in reverse order needs
    // one whole scan per newly anchored node, and this runs synchronously
    // during compaction on a graph that can hold tens of thousands of them.
    // Indexing once by source and walking outward touches each edge a bounded
    // number of times instead.
    const outgoing = new Map();
    for (const [, meta] of edgeMeta) {
      const list = outgoing.get(meta.from);
      if (list) list.push(meta.to);
      else outgoing.set(meta.from, [meta.to]);
    }
    const queue = [...anchored];
    while (queue.length) {
      const from = queue.pop();
      const targets = outgoing.get(from);
      if (!targets) continue;
      for (const to of targets) {
        if (anchored.has(to)) continue;
        anchored.add(to);
        queue.push(to);
      }
    }
    const cap = maxStructureNodes();
    if (nodes.size > cap) {
      const evictable = [...nodeMeta.entries()]
        .filter(([id]) => !anchored.has(id))
        .sort((a, b) => (b[1].at || 0) - (a[1].at || 0));
      const keepStructure = Math.max(0, cap - anchored.size);
      for (const [id] of evictable.slice(keepStructure)) nodes.delete(id);
      // Edges whose endpoints are gone would anchor a finding to nothing,
      // which is the dangling reference this design forbids everywhere else.
      for (const [key, meta] of edgeMeta) {
        if (!nodes.has(meta.from) || !nodes.has(meta.to)) edges.delete(key);
      }
    }
    // Budget only surviving nodes; evicted snapshots must not crowd out live ones.
    const carriers = [...snaps.entries()]
      .filter(([id]) => nodes.has(id))
      .map(([id, v]) => ({ id, at: v.at, size: v.snapshot.length }))
      .sort((a, b) => b.at - a.at);
    let spent = 0;
    const budget = snapshotBudgetBytes();
    const keep = new Map();
    for (const c of carriers) {
      if (!needed.has(c.id) && spent + c.size > budget) continue;
      spent += c.size;
      keep.set(c.id, snaps.get(c.id));
    }


    const out = [...edges.values(), ...nodes.values()].join('\n') + '\n';
    const tmp = path + '.compact';
    writeFileSync(tmp, out, { mode: 0o600 });
    // From the last whole line: another writer may have been in the middle of one.
    carryAppended(path, log.lastIndexOf(10) + 1, tmp);
    renameSync(tmp, path);
    // The surviving snapshots are rewritten to their own file, which is also
    // what migrates a graph that still had them inline.
    //
    // UNREADABLE LINES FIRST AND VERBATIM. This rebuild replaces the file, so
    // anything omitted here is deleted permanently -- which made the missing
    // counterpart to the main log's `raw:` bucket a real data-loss path, not a
    // theoretical one. Each survivor also keeps ITS OWN `v` rather than being
    // restamped to GRAPH_VERSION, so no record is relabelled as something this
    // reader wrote.
    const snapLines = [
      ...rawSnaps,
      ...[...keep.entries()].map(([id, s]) =>
        JSON.stringify({ t: 's', v: s.v ?? GRAPH_VERSION, id, snapshot: s.snapshot, at: s.at })
      ),
    ];
    const snapOut = snapLines.join('\n') + (snapLines.length ? '\n' : '');
    const snapTmp = snapshotsPath(dir) + '.compact';
    writeFileSync(snapTmp, snapOut, { mode: 0o600 });
    carryAppended(snapshotsPath(dir), sidecarSize, snapTmp);
    renameSync(snapTmp, snapshotsPath(dir));
    writeFileSync(
      markerPath(dir),
      // The baseline is the PAIR, matching what the trigger measures.
      JSON.stringify({ sizeAfter: out.length + snapOut.length, at: Date.now() }),
      { mode: 0o600 }
    );
  } catch {
    // Compaction is an optimization. A failure leaves the log exactly as it
    // was, which is correct if larger than it needs to be.
  }
}

/** A compaction claim this old was left by a killed process. */
const COMPACT_CLAIM_STALE_MS = 10 * 60_000;

/** Takes the claim to compact, or says another process has it. Never waits. */
function claimCompaction(claim) {
  try {
    closeSync(openSync(claim, 'wx', 0o600));
    return true;
  } catch {
    try {
      // Cleared once stale; the next append that finds the log large compacts.
      if (Date.now() - statSync(claim).mtimeMs > COMPACT_CLAIM_STALE_MS) unlinkSync(claim);
    } catch {
      // Released meanwhile.
    }
    return false;
  }
}

const sizeOf = (path) => {
  try {
    return statSync(path).size;
  } catch {
    return 0;
  }
};

/**
 * Copies to `target` what was appended to `path` past `from`. Writers do not
 * wait for a compaction, so without this the rename dropped what they recorded
 * while it ran.
 */
function carryAppended(path, from, target) {
  if (sizeOf(path) <= from) return;
  const fd = openSync(path, 'r');
  try {
    const rest = Buffer.alloc(fstatSync(fd).size - from);
    const read = readSync(fd, rest, 0, rest.length, from);
    appendFileSync(target, rest.subarray(0, read));
  } finally {
    closeSync(fd);
  }
}

/**
 * The open batch, or null. See `withBatchedWrites`.
 *
 * Module-level because the writers this redirects -- `putNode`, `putEdge` --
 * are called from deep inside `indexFile`, and threading a buffer down through
 * them would change every signature in the store to serve one caller.
 */
let openBatch = null;

/**
 * Collects every write inside `fn` into ONE append.
 *
 * WHY THIS EXISTS. Each record costs a lock acquire (`openSync` with `wx`), an
 * append, a compaction check and a lock release -- around six filesystem
 * operations. That is the right trade for the ordinary case, where a tool call
 * produces a handful of records and durability per record is what matters.
 *
 * It is the wrong trade by two orders of magnitude for indexing a project:
 * measured on this repository, seeding managed 26 files in 1,221 ms, roughly
 * 900 records at 1.3 ms each, and hit its deadline having indexed under a tenth
 * of the tree. Disabling snapshots changed it by one file, which is what ruled
 * out the obvious suspect and left the lock.
 *
 * SAFE BECAUSE THE ORDER IS PRESERVED. Records accumulate in call order, so the
 * store's one real ordering guarantee -- a node is written before the edges that
 * name it -- survives batching exactly as it survives a direct append. A tear
 * during the single flush leaves a prefix, which is the same failure the
 * unbatched path already has and which `load()` already tolerates.
 *
 * The flush is in a `finally`: a throw inside `fn` must not leave the batch
 * open, or every subsequent write in the process would buffer into a scope
 * nobody will ever flush.
 *
 * `onFlush`, when given, receives the flush's outcome. The writes inside were
 * told `queued`, so a caller that reports what it wrote -- `indexFile` marking
 * symbols indexed -- learns here whether they persisted. A nested scope's
 * callback runs when the outer batch flushes, since that is when its writes do.
 */
export function withBatchedWrites(dir, fn, onFlush) {
  // Nested scopes join the outer batch rather than opening a second one, which
  // would flush the inner half early and reorder it ahead of the outer's.
  if (openBatch) {
    if (onFlush) openBatch.onFlush.push(onFlush);
    return fn();
  }
  const batch = { dir, records: [], snapshots: [], onFlush: onFlush ? [onFlush] : [] };
  openBatch = batch;
  try {
    return fn();
  } finally {
    openBatch = null;
    // The writes inside the batch were told `queued`; this flush is where they
    // persist or are rejected, and a rejection is reported here.
    const written = batch.records.length ? appendAll(dir, batch.records) : persisted();
    // As unbatched: a snapshot is written only for a node that was. A rejected
    // flush must stay the store's reported rejection, not be replaced by the
    // snapshot sidecar's own follow-on failure.
    if (accepted(written)) appendSnapshots(dir, batch.snapshots);
    for (const callback of batch.onFlush) callback(written);
  }
}

/**
 * How many times the log has actually been locked and appended to.
 *
 * EXPORTED FOR THE ONE PROPERTY THAT WAS ONLY EVER MEASURABLE AS A CLOCK.
 * Batching exists because an unbatched seed pays a lock, an append, a
 * compaction check and a release per record -- so the regression is a COUNT,
 * about six filesystem operations times the number of records, and it had been
 * tested as a wall-clock budget instead. Four formulations of that test failed
 * under parallel load, each one measuring the machine somewhere, because a time
 * is the load times the count and only one of those factors is the subject.
 * This reports the count directly. It only ever grows, so a caller reads it
 * before and after and takes the difference.
 */
let writeCycles = 0;

/** Log appends performed so far in this process. See `writeCycles`. */
export function logWriteCycles() {
  return writeCycles;
}

function appendAll(dir, records) {
  if (!records.length) return persisted();
  // A batch for a DIFFERENT directory is not ours to hold: a session touching
  // two checkouts writes to two graphs, and buffering one into the other's
  // flush would put a file node in the wrong project's graph.
  if (openBatch && openBatch.dir === dir) {
    openBatch.records.push(...withRids(records));
    return queued('batched');
  }
  const stamped = withRids(records);
  try {
    // UNDER A WRITE LEASE (#542): a store in maintenance is not written; the
    // records go to its spool instead and are replayed after cutover.
    const lease = withWriteLease(dir, () => appendGraph(dir, stamped), undefined, {
      queue: (state) => spool(dir, storeRelative(dir, logPath(dir)), stamped, state),
    });
    if (!lease.admitted) return lease.value;
    // Counted here and not at the top: a buffered or spooled write returns
    // above, and a throw leaves the count where it was. What this reports is
    // appends that reached the disk.
    writeCycles += 1;
    return persisted();
  } catch (error) {
    // The graph is an optimization. Failing to write one must never fail the
    // user's tool call -- but it is no longer reported as a success (#542).
    return rejected({ store: dir, op: 'graph-append', file: logPath(dir), error });
  }
}

/** The append itself, run only once a lease has admitted it. */
function appendGraph(dir, records) {
  // 0o700 AND an explicit chmod. `recursive: true` applies the mode only to
  // directories it actually creates, and the process umask masks it further,
  // so the mode argument alone does not guarantee the result -- which is how
  // this shipped group- and world-readable while a test claimed otherwise.
  // (That test asserted on POSIX bits and was skipped on Windows, so it never
  // ran where it would have failed.)
  const created = !existsSync(dir);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  try {
    chmodSync(dir, 0o700);
  } catch {
    // Not POSIX, or not ours to chmod. The mkdir mode above still applies
    // where it can, and failing here must not stop the write.
  }
  ignoreSelf(dir, { created });
  // ONE appendFileSync for the whole group, inside ONE lock: a caller that
  // needs several records to be observed together cannot get that by looping,
  // because every iteration is a separate crash point.
  const payload = records.map((record) => JSON.stringify(record) + '\n').join('');
  withLock(dir, (held) => {
    appendFileSync(logPath(dir), payload);
    // ONLY THE HOLDER COMPACTS. The lock is not waited for, so while one hook
    // rewrote a large log every other one that appended found it still large
    // and rewrote it too: the more hooks ran, the more each of them did.
    if (held) compactIfWasteful(dir);
  });
}

/** Records one line. The overwhelmingly common case, and unchanged. */
function append(dir, record) {
  return appendAll(dir, [record]);
}

/**
 * Records a node. Repeat writes are expected and cheap -- the fold keeps the
 * LAST record for an id, so re-observing a file with a new hash is how an
 * update is expressed. There is no in-place mutation anywhere in this store.
 */
export function putNode(dir, node) {
  const written = writeNode(dir, node);
  return accepted(written) ? written.id : null;
}

/**
 * Records a node and says what became of it: `{ id, outcome, reason? }`.
 *
 * putNode returns the id ONLY when the node was persisted or queued, and null
 * otherwise. It used to return the id whatever happened -- including after the
 * write had failed or the graph was switched off -- so a caller could not tell
 * a stored node from a discarded one (#542). Callers that chain on the id
 * (indexFile mints a file node, then edges symbols to it) pass the null on,
 * and putEdge writes no edge to a node that was never written.
 */
export function writeNode(dir, { kind, key, ...rest }) {
  if (!NODE_KINDS.includes(kind)) throw new Error(`unknown node kind: ${kind}`);
  const id = nodeId(kind, key);
  // NEVER THROWS when switched off: a measurement switch must not become a
  // crash. It is still `rejected`, because nothing was written.
  if (wikiDisabled())
    return { id, ...rejected({ store: dir, op: 'graph-node', reason: 'graph disabled', quiet: true }) };
  // `rest` is spread FIRST so it can never override the bookkeeping fields.
  // Spreading it after `id` let a caller passing a whole existing node back in
  // -- which curate.mjs does on every pin, retire and correct -- carry a stale
  // `id` or `t` through and write a record that no longer matches its own key.
  const { snapshot, ...fields } = rest;
  const at = Date.now();
  const records = [
    { ...fields, t: 'n', v: GRAPH_VERSION, id, kind, key: canonicalKey(kind, key), at },
  ];
  // SEPARATE RECORD, so `load()` can skip the bytes rather than parse and drop
  // them. Written after the node: a torn write then loses a snapshot, which
  // degrades to the ordinary redirect, rather than losing the node itself.
  const outcome = appendAll(dir, records);
  // Written AFTER the node and to a different file: a failure here costs a
  // snapshot, which degrades to the ordinary redirect, never the node. Only a
  // node that was accepted gets one.
  if (accepted(outcome) && typeof snapshot === 'string' && snapshot) {
    appendSnapshot(dir, { t: 's', v: GRAPH_VERSION, id, snapshot, at });
  }
  return { id, ...outcome };
}

/** Records an edge. */
export function putEdge(dir, from, edge, to) {
  return accepted(writeEdge(dir, from, edge, to));
}

/** Records an edge and says what became of it. */
export function writeEdge(dir, from, edge, to) {
  if (!EDGE_KINDS.includes(edge)) throw new Error(`unknown edge kind: ${edge}`);
  // The kind check stays ABOVE the gate: a disabled graph should not turn a
  // programming error into silence, or the bug reappears when it is re-enabled.
  if (wikiDisabled())
    return rejected({ store: dir, op: 'graph-edge', reason: 'graph disabled', quiet: true });
  // AN EDGE TO A NODE THAT WAS NEVER WRITTEN is not written either. putNode
  // returns null for a rejected node, and a dangling edge naming `null` would
  // be stored and folded as if it meant something.
  if (!from || !to)
    return rejected({ store: dir, op: 'graph-edge', reason: 'endpoint was not written', quiet: true });
  return append(dir, { t: 'e', v: GRAPH_VERSION, from, edge, to, at: Date.now() });
}

/**
 * Writes a node together with its outgoing edges as a SINGLE append.
 *
 * A finding is only meaningful with its `derived_from` anchors: the anchors are
 * what let it be invalidated when the code moves, and `writeHarvested` refuses
 * to store one that resolved none. Writing the node and then looping `putEdge`
 * left a window -- one append per edge, in a DETACHED worker that a session end
 * or a sleeping machine can kill at any instant -- where the node landed and its
 * edges did not. The result is exactly the record this store promises never to
 * create: an active finding anchored to nothing, unfalsifiable, served as
 * current forever.
 *
 * THE NODE IS WRITTEN LAST, and that ordering is the actual guarantee. One
 * `appendFileSync` can still tear if the process dies mid-write, so ordering is
 * what makes the surviving prefix safe: a tear leaves edges whose `from` names
 * no node, and every consumer already dereferences that through a
 * `nodes.get(...)` guard (`findingsFor`, `audit`, `sweep`), so a dangling edge
 * is inert. The reverse order has no such property. A torn final line is
 * discarded by `load()`, which skips unparseable records by design.
 */
export function writeNodeWithEdges(dir, { kind, key, ...rest }, edges = []) {
  if (!NODE_KINDS.includes(kind)) throw new Error(`unknown node kind: ${kind}`);

  const id = nodeId(kind, key);
  // One timestamp for the whole group: the node and its anchors were decided
  // together, so a reader comparing `at` should see them as one event.
  const at = Date.now();

  const records = [];
  for (const { edge, to } of edges) {
    if (!EDGE_KINDS.includes(edge)) throw new Error(`unknown edge kind: ${edge}`);
    records.push({ t: 'e', v: GRAPH_VERSION, from: id, edge, to, at });
  }
  // `rest` first, for the same reason as putNode: it can never override the
  // bookkeeping fields.
  records.push({ ...rest, t: 'n', v: GRAPH_VERSION, id, kind, key: canonicalKey(kind, key), at });

  return { id, ...appendAll(dir, records) };
}

/** putNodeWithEdges' id when the group was accepted, else null. */
export function putNodeWithEdges(dir, node, edges = []) {
  const written = writeNodeWithEdges(dir, node, edges);
  return accepted(written) ? written.id : null;
}

/**
 * Folds the log into a graph.
 *
 * A corrupt line is SKIPPED rather than thrown on. A partially written final
 * line is the normal consequence of a process being killed mid-append, and one
 * bad line must not make the entire accumulated graph unreadable.
 */
/** Appends one snapshot record. Failure here must never fail a graph write. */
function appendSnapshot(dir, record) {
  if (openBatch && openBatch.dir === dir) {
    openBatch.snapshots.push(record);
    return queued('batched');
  }
  return appendSnapshots(dir, [record]);
}

/**
 * Appends snapshot records in ONE write. A batch flush used to call
 * appendSnapshot per record, so indexing a file with hundreds of symbols paid
 * one open/append/close per symbol on top of the batched graph append.
 */
function appendSnapshots(dir, records) {
  if (!records.length) return persisted();
  try {
    const payload = records.map((record) => JSON.stringify(record) + '\n').join('');
    const lease = withWriteLease(dir, () => appendFileSync(snapshotsPath(dir), payload), undefined, {
      queue: (state) => spool(dir, storeRelative(dir, snapshotsPath(dir)), records, state),
    });
    if (!lease.admitted) return lease.value;
    return persisted();
  } catch (error) {
    // The node is already durable; the snapshot is an optimization -- but a
    // lost one is reported, not hidden (#542).
    return rejected({ store: dir, op: 'snapshot-append', file: snapshotsPath(dir), error });
  }
}

/**
 * Every snapshot record, latest wins. Read only when a caller asks.
 *
 * `unreadable` collects the RAW LINES this reader rejected, and it is the reason
 * this function reports them at all rather than just dropping them. `load` has
 * no use for them -- a reader that cannot interpret a record must ignore it --
 * but `compactIfWasteful` REBUILDS this file from what it read, so for the
 * compactor "ignore" and "delete permanently" are the same operation. The main
 * log already keeps what it cannot parse (the `raw:` bucket); the sidecar had no
 * equivalent, which made it the one asymmetric, destructive path in an otherwise
 * append-only store.
 *
 * This is not hypothetical here: hooks-core is vendored into eleven client
 * directories that update independently, so a stale client compacting a graph a
 * newer client has already written to is the expected steady state, not an edge
 * case.
 */
function readSnapshots(dir) {
  /** @type {object[]} */ const out = [];
  /** @type {string[]} */ const unreadable = [];
  try {
    for (const line of readFileSync(snapshotsPath(dir), 'utf8').split('\n')) {
      if (!line) continue;
      try {
        const rec = JSON.parse(line);
        // THE SAME RANGE AS THE MAIN LOG, deliberately. An equality check here
        // was the quietest of the three: a bump would have made every stored
        // snapshot unreadable, and the very next compaction would have deleted
        // them for good.
        if (!readable(rec)) {
          unreadable.push(line);
          continue;
        }
        // A RECORD WITH NO `id` IS KEPT VERBATIM, NOT DROPPED SILENTLY. It
        // cannot be attributed to a node, so it is useless to `load` -- but this
        // used to put it in neither bucket, and `compactIfWasteful` rebuilds the
        // sidecar from `records` plus `unreadable`, so a line in neither was
        // deleted permanently by the next compaction. That is the same shape as
        // the Critical this reader's version check already fixed, and the same
        // asymmetry: for the compactor, "ignore" and "destroy" are one operation.
        // Unreachable today because every writer sets `id`; a reader is not the
        // right place to rely on that.
        if (rec.id) out.push(upcast(rec));
        else unreadable.push(line);
      } catch {
        // A torn line costs one snapshot -- and it is NOT preserved, because a
        // half-written line is not a record from another version, it is
        // garbage. Distinguishing the two is the whole point of parsing first.
      }
    }
  } catch {
    /* no sidecar yet */
  }
  return { records: out, unreadable };
}

/**
 * @param {object} [options]
 * @param {boolean} [options.snapshots] Parse stored file contents as well.
 *
 * SNAPSHOTS ARE SKIPPED BY DEFAULT, and skipped WITHOUT PARSING.
 *
 * They are ~95% of the bytes and are read by two call sites: the staleness
 * diff for a content-dependent finding, and the zero-turn refusal. Neither is
 * on the path that runs before every tool call, and that path was paying 232 ms
 * a call to parse them -- measured, on a 23.8 MB graph.
 *
 * The skip is a string comparison on the record prefix, so the JSON parser
 * never sees the payload. Parsing and then discarding would have cost the same
 * as keeping it, which is the whole reason this is a separate record type.
 */
/**
 * Whether the graph is switched off entirely.
 *
 * FOR MEASUREMENT, NOT FOR USERS. A benchmark arm needs to isolate what the
 * graph costs when it can deliver nothing -- which is its situation in any
 * single-shot harness, because every run gets a throwaway HOME so the store
 * starts empty and a finding harvested at Stop cannot help the session that
 * produced it. What is left is pure overhead, and measuring it needs an arm
 * with the graph off and everything else identical.
 *
 * NOT the same as pointing TOKEN_OPTIMIZER_WIKI_DIR at an empty directory: that
 * stops delivery but leaves harvest writing, so the arm would measure something
 * other than what it claims.
 *
 * Only the affirmative spellings count, so an empty or `0` value cannot switch
 * the product's main feature off by accident.
 */
export function wikiDisabled() {
  return flagOn('TOKEN_OPTIMIZER_WIKI_DISABLED');

}

/**
 * The graph's FINDING nodes only, for a caller that filters findings first.
 *
 * Every tool call asks "does any finding apply to this command", and answering it
 * with load() parsed the whole log: on an 8.6 MB graph -- 11,433 symbol nodes and
 * 33,628 edges around 194 findings -- that was 109 ms of a 147 ms PreToolUse
 * (issue #473, defect 9). A line is a finding only if it carries an unescaped
 * `"kind":"finding"`, which JSON can produce only as the node's own field, so the
 * test is a substring search and the parser never sees the rest.
 *
 * `partial` is set so a caller that goes on to need anchors, edges or symbols
 * knows to load() the full graph -- which, once findings are filtered, it does
 * for a few calls in a hundred rather than for every one.
 */
export function loadFindings(dir) {
  const view = graphView(dir);
  return {
    nodes: view?.findings ?? new Map(),
    edges: [],
    partial: true,
    // Which findings a touch of file `id` may reach. Never too few: a caller
    // that gets none is done, and one that gets some loads the full graph.
    anchored: (id, options) => (view ? anchoredFindings(view, id, options) : []),
  };
}

/** The indexed view of this graph (findings-index.mjs), or null without one. */
function graphView(dir) {
  const path = logPath(dir);
  if (wikiDisabled() || !existsSync(path)) return null;
  return indexedView(path, { fold: foldView, versions: SUPPORTED_VERSIONS, fileId });
}

const fileId = (path) => nodeId('file', path);

/** Records a view is made of; everything else is skipped without parsing. */
const VIEW_RECORD = /"kind":"(?:finding|file|task|symbol)"|"edge":"(?:derived_from|contains)"/;

const addTo = (map, key, value) => {
  const set = map.get(key);
  if (set) set.add(value);
  else map.set(key, new Set([value]));
};

/** Folds these log lines into `view`; the last record of a node wins. */
function foldView(text, view) {
  for (const line of text.split('\n')) {
    if (!VIEW_RECORD.test(line)) continue;
    let record;
    try {
      record = JSON.parse(line);
    } catch {
      continue;
    }
    if (!readable(record)) continue;
    record = upcast(record);
    if (record.t === 'e') {
      if (record.edge === 'derived_from') addTo(view.derived, record.from, record.to);
      else if (record.edge === 'contains') addTo(view.contains, record.to, record.from);
    } else if (record.t === 'n') {
      const { id, kind } = record;
      if (kind === 'finding') view.findings.set(id, record);
      else if (kind === 'file') view.files.set(id, record.hash === EMPTY_CONTENT_HASH ? '' : record.hash || '');
      else if (kind === 'task') view.tasks.add(id);
      else if (kind === 'symbol' && record.file) {
        view.symbolFiles.set(id, record.file);
        if (record.name?.includes('.') && languageOf(record.file) === 'py') view.qualified.set(id, record);
      }
    }
  }
}

/**
 * The qualified Python names (`Class.method`) tracked in one file, as symbol
 * nodes. Read on every Python capture, so from the index and not the log.
 */
export function loadQualifiedSymbols(dir, file) {
  return [...(graphView(dir)?.qualified.values() ?? [])].filter((node) => node.file === file);
}

export function load(dir, { snapshots = false } = {}) {
  const nodes = new Map();
  const edges = [];
  // GATED AT THE STORAGE LAYER, not at the callers. This and the two writers
  // below are the choke point every higher-level path funnels through; gating
  // callers instead would mean finding all of them, and one missed site would
  // leave a "disabled" arm quietly reading or writing.
  if (wikiDisabled()) return { nodes, edges };
  const path = logPath(dir);
  if (!existsSync(path)) return { nodes, edges };

  const pending = snapshots ? new Map() : null;
  for (const line of readFileSync(path, 'utf8').split('\n')) {
    if (!line) continue;
    // Older graphs kept these inline. Skipped without parsing, and moved out
    // by the next compaction.
    if (line.startsWith('{"t":"s"')) {
      if (!snapshots) continue;
      try {
        const rec = JSON.parse(line);
        // Inline snapshots from an older graph: same range, same reason. These
        // are precisely the records most likely to predate a bump.
        if (readable(rec)) {
          const snap = upcast(rec);
          pending.set(snap.id, snap.snapshot);
        }
      } catch {
        /* a torn line costs one snapshot, not the graph */
      }
      continue;
    }
    let record;
    try {
      record = JSON.parse(line);
    } catch {
      continue;
    }
    // A record this reader cannot interpret is skipped, not guessed at: a
    // version from the FUTURE derived its ids and hashes in a way we do not
    // know, so honouring it produces confident nonsense rather than a visible
    // error. A record from the PAST is upcast, never skipped -- skipping it is
    // data loss, and this comparison used to be an equality, which made the
    // first version bump a silent delete of every graph on disk.
    if (!readable(record)) continue;
    record = upcast(record);
    if (record.t === 'n') nodes.set(record.id, record);
    else if (record.t === 'e') edges.push(record);
  }


  // Re-attached after the sweep, so a snapshot record may appear before or
  // after the node it belongs to.
  if (pending) {
    // A reader has no use for the lines it could not interpret; only the
    // compactor does, because only the compactor rewrites the file.
    for (const rec of readSnapshots(dir).records) pending.set(rec.id, rec.snapshot);
    for (const [id, snapshot] of pending) {
      const node = nodes.get(id);
      if (node) nodes.set(id, { ...node, snapshot });
    }
  }

  return { nodes, edges };
}

/**
 * The sha256 of nothing.
 *
 * Every empty file in a repository shares this hash, and they are not the same
 * file in any sense a reader cares about -- a `.gitkeep` beside an empty
 * `index.js` beside a placeholder test. Grouping them would make one finding
 * about one empty file surface on every other, which is noise wearing the
 * shape of a feature.
 */
const EMPTY_CONTENT_HASH = 'e3b0c44298fc1c14';

/**
 * How many identical copies of one file are followed.
 *
 * A vendored core in eleven directories is the case this exists for; a
 * generated asset checked in five hundred times is the case that would turn one
 * retrieval into a scan. The cap is far above any real vendoring and far below
 * anything pathological, and it is applied to the PEERS rather than to the
 * findings so the ranking below still chooses among a full candidate set.
 */
const MAX_CONTENT_PEERS = 32;

/**
 * Other paths in THIS graph holding byte-identical content to `anchorId`.
 *
 * WHY CONTENT IS NOT A SECOND IDENTITY. The obvious implementation of #319 --
 * the deleted `contentAnchor` -- minted a second anchor id of the form
 * `content:<hash>:<size>`, and that is the one thing this codebase has already
 * been burned by: `canonicalKey` lives INSIDE `nodeId` precisely because a
 * caller that forgot produced a second node for a file that already existed and
 * split its findings invisibly. A second identity for the same file is that
 * defect by construction.
 *
 * So nothing new is stored and no node is created. A file node already carries
 * the sha256 of its contents, because staleness needs it -- content identity
 * has been sitting in the graph since P2. This is an index over what is already
 * there, which means it cannot split a history: there is still exactly one node
 * per path, and a finding still has exactly one set of `derived_from` edges.
 *
 * STALENESS IS UNAFFECTED, and follows the path exactly as before. That falls
 * out rather than being decided: content identity IS the hash, so a file whose
 * bytes change simply stops matching the group and starts matching whichever
 * group its new bytes belong to. There is no such thing as a stale content
 * anchor to invalidate.
 *
 * SCOPE IS ONE GRAPH, deliberately. This can only ever surface findings that
 * are already in the graph being read, so it opens no path between projects and
 * changes nothing about `fleet.mjs` or the shared tier, which remain the only
 * cross-project transfer and keep their own gates. See docs/WIKI_GRAPH.md for
 * why the cross-repository half of #319 needs a storage decision this does not
 * take.
 */
export function contentPeers(graph, anchorId) {
  const anchor = graph.nodes.get(anchorId);
  if (!anchor || anchor.kind !== 'file') return [];

  const hash = typeof anchor.hash === 'string' ? anchor.hash : '';
  // A file node minted for an IMPORT TARGET carries no hash at all -- see
  // `indexFile`, which creates one for every resolved import without reading
  // it. Grouping on a missing hash would make every unread import in the
  // repository one content group, which is the largest possible wrong answer.
  if (!hash || hash === EMPTY_CONTENT_HASH) return [];

  const peers = [];
  for (const node of graph.nodes.values()) {
    if (peers.length >= MAX_CONTENT_PEERS) break;
    if (node.kind !== 'file' || node.id === anchorId) continue;
    if (node.hash !== hash) continue;

    // THE HASH IS TRUNCATED TO 64 BITS -- `staleness.mjs` slices the sha256 to
    // sixteen hex characters -- so equal hashes are strong evidence of equal
    // content and not proof of it, and two unrelated files sharing a digest
    // would silently share each other's findings. The deleted `contentAnchor`
    // carried a size beside the digest for exactly this reason, and `indexFile`
    // now records one.
    //
    // ABSENCE IS PERMISSIVE, and deliberately. A node written before `bytes`
    // existed, or one minted for an import target and never read, has none --
    // and refusing to group those would make the feature quietly stop working
    // on every graph that predates it, healing only as files happen to be
    // touched. Where both sides know their size they must agree.
    const mine = anchor.bytes;
    const theirs = node.bytes;
    if (typeof mine === 'number' && typeof theirs === 'number' && mine !== theirs) continue;

    peers.push(node.id);
  }
  return peers;
}

/**
 * Findings reachable from a file or symbol, by traversal.
 *
 * This is the retrieval primitive the whole design rests on -- no embeddings,
 * no vector index. It follows `derived_from` edges backwards from an anchor to
 * the findings that depend on it, then one hop further through `contains` so
 * that touching a file also surfaces findings about the symbols inside it.
 *
 * AND ACROSS IDENTICAL COPIES. A vendored file is the same file wherever it
 * sits, whatever path each copy is given, so a finding about one copy is a
 * finding about all of them. This repository is its own example: the shared
 * hook core is vendored into eleven directories, byte-identical, and until now
 * a finding recorded against one of them was invisible from the other ten.
 * `contentPeers` explains why this is an index rather than a second identity.
 */
export function findingsFor(graph, anchorId, { limit = 20 } = {}) {
  const anchors = new Set([anchorId, ...contentPeers(graph, anchorId)]);
  for (const edge of graph.edges) {
    // Symbols are expanded from every anchor, not only the one asked for: a
    // finding about a function inside a vendored file is exactly as applicable
    // in the copy the reader is actually touching.
    if (edge.edge === 'contains' && anchors.has(edge.from)) anchors.add(edge.to);
  }

  const found = [];
  // DEDUPED BY ID. A finding can now be reached more than once -- through a file
  // and a symbol it contains, or through two identical copies of the same file
  // -- and returning it twice would spend the injection budget twice on one
  // claim and let it outrank a rival by being duplicated.
  const seen = new Set();
  for (const edge of graph.edges) {
    if (edge.edge !== 'derived_from' || !anchors.has(edge.to)) continue;
    const node = graph.nodes.get(edge.from);
    // Retired findings are excluded at the SOURCE so no consumer has to
    // remember to filter them. A withdrawn claim reaching a model through some
    // path that forgot is the failure this centralisation prevents.
    if (!node || node.kind !== 'finding' || node.retired) continue;
    if (seen.has(node.id)) continue;
    seen.add(node.id);
    found.push(node);
  }

  // Ranked by confidence x recency, per the design. The hard token budget that
  // consumes this ranking arrives in P4; ordering correctly is P1's job.
  const now = Date.now();
  const DAY = 86_400_000;
  return found
    .sort((a, b) => score(b, now, DAY) - score(a, now, DAY))
    .slice(0, limit);
}

/**
 * Provenance multipliers, applied here because this is the only ranking.
 *
 * curate.mjs has declared HUMAN_WEIGHT since it was written and nothing ever
 * consumed it, so a person's correction ranked exactly level with a machine
 * guess of equal confidence -- the one thing the origin field exists to prevent.
 * Kept as a local table rather than imported to avoid a cycle: curate.mjs
 * already imports from this module.
 */
const ORIGIN_WEIGHT = { human: 1.5, agent: 1.2, harvested: 1 };

function score(node, now, DAY) {
  const confidence = typeof node.confidence === 'number' ? node.confidence : 0.5;
  // Half-life of 30 days: a finding stays useful for a long time but a fresh
  // one outranks a stale one of equal confidence.
  const ageDays = (now - (node.at || now)) / DAY;
  const weight = ORIGIN_WEIGHT[node.origin] ?? 1;
  return confidence * weight * Math.pow(0.5, ageDays / 30);
}

/**
 * Structural harvest from one observed tool call. Free, and cannot be wrong.
 *
 * It records only what demonstrably happened -- this file was touched, at this
 * content hash, by this task. No claims, no inference. The semantic layer that
 * extracts findings arrives in P3 and runs out-of-band.
 */
export function harvest(dir, { filePath, sessionId, action, hash: precomputed }) {
  if (!filePath) return null;

  // The caller may already hold the file's hash. Recomputing it here meant the
  // hook read every touched file TWICE -- once for this hash and once for
  // indexFile -- on the critical path of every allowed tool call.
  const hash = precomputed ?? contentHash(filePath);
  if (hash === null) return null;

  const fileNode = putNode(dir, { kind: 'file', key: filePath, hash, lastAction: action });

  if (sessionId) {
    const taskNode = putNode(dir, { kind: 'task', key: sessionId });
    putEdge(dir, taskNode, 'derived_from', fileNode);
  }
  return fileNode;
}
