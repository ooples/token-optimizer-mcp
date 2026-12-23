/**
 * Smart Grep Tool - 80% Token Reduction
 *
 * Achieves token reduction through:
 * 1. Match-only output (line numbers + matched text, not full files)
 * 2. Context line control (configurable before/after lines)
 * 3. Pattern caching (reuse search results)
 * 4. Result pagination (limit matches returned)
 * 5. Smart file filtering (skip binary, node_modules, etc.)
 *
 * Target: 80% reduction vs returning full file contents
 */

import { readFileSync, statSync } from 'fs';
import {
  boundedGlobStream,
  traversalDeadlineMs,
  type StreamState,
  type TruncationReason,
} from '../shared/bounded-traversal.js';
import { relative, join, resolve } from 'path';
import { spawn } from 'child_process';
import { lstat, open } from 'fs/promises';
import { homedir } from 'os';
import { CacheEngine, resolveCacheLocation } from '../../core/cache-engine.js';
import { TokenCounter } from '../../core/token-counter.js';
import { MetricsCollector } from '../../core/metrics.js';
import { generateCacheKey } from '../shared/hash-utils.js';
import { fsGeneration } from '../../utils/fs-generation.js';
import {
  detectFileType,
  KNOWN_BINARY_EXTENSIONS,
} from '../shared/syntax-utils.js';
import { appendAll } from '../shared/append-all.js';
import { resolveSearchScope } from '../../utils/search-scope.js';

/**
 * The most this tool will ever return in one response.
 *
 * Roughly 4% of a 200k context window: large enough that ordinary searches are
 * never trimmed, small enough that a pathological one cannot evict the
 * conversation it was meant to serve. Callers who genuinely want more page
 * through it with `offset`.
 */
const MAX_RESPONSE_TOKENS = 8_000;

/**
 * More distinct matched texts than this and the set is not an aggregate.
 * The summary exists to answer "which X are there" in one call; past a few
 * hundred values it is a second copy of the match list, not a summary of it.
 */
const MAX_DISTINCT_MATCHES = 500;

/** The distinct summary's own share of the response. */
const MAX_DISTINCT_TOKENS = 4_000;

/** One hit on the wire: [line number, line text], plus anything optional. */
export type CompactHit = [number, string] | [number, string, HitExtra];

/** What a hit carries beyond its line, only when present. */
type HitExtra = {
  columns?: number[];
  before?: string[];
  after?: string[];
  contextOmitted?: number;
};

/**
 * THE SHAPE A MATCH LIST CROSSES THE WIRE IN: one key per file, each hit a
 * `[line, text]` pair.
 *
 * Measured on the THOL `code-settings-inventory-django` task (#565): a record
 * per hit, `{"file":...,"lineNumber":...,"line":...,"match":...}`, spent most of
 * every response repeating its own keys and the file path. It also ran the
 * 8,000-token budget out at ~225 of 577 hits. The model paged three times and
 * cost 2.27x a plain `grep -oh | sort -u`. Here the path is written once per
 * file. `match` is dropped because it is a substring of the line already sent,
 * and the distinct summary carries every matched text.
 */
export function compactGrepMatches(
  matches: GrepMatch[],
  share = false
): Record<string, CompactHit[]> {
  return packGrepPage(matches, share).hits;
}

const CONTEXT_NOTE =
  'Overlapping context is shared by line number within each file on this page.';

/** Match exact displayed bytes. A long hit's window may differ from its context prefix. */
function displayedAt(hit: GrepMatch, line: number): string | undefined {
  const offset = line - hit.lineNumber;
  if (offset === 0) return hit.line;
  return offset < 0 ? hit.before?.at(offset) : hit.after?.[offset - 1];
}

function packGrepPage(
  matches: GrepMatch[],
  share: boolean
): {
  hits: Record<string, CompactHit[]>;
  shared: boolean;
} {
  let savedChars = 0;
  // A Map, not an object literal: a file named `__proto__` assigned onto `{}`
  // sets the object's prototype instead of adding a key, and its hits vanish
  // from the JSON. Object.fromEntries defines every key as an own property.
  const byFile = new Map<string, CompactHit[]>();
  for (let i = 0; i < matches.length; i++) {
    const m = matches[i];
    const extra: HitExtra = {};
    const columns =
      m.columns ?? (m.column !== undefined ? [m.column] : undefined);
    if (columns) extra.columns = columns;
    // Trim only the far ends so remaining arrays stay adjacent to their hit.
    // Before lines may be supplied by the previous hit and its context. After
    // lines are shared only from the next hit onward, never from its before
    // array. This gives every line between two hits a non-circular owner.
    if (m.before?.length) {
      const prev = matches[i - 1];
      let start = 0;
      if (share && prev?.file === m.file && prev.lineNumber < m.lineNumber) {
        const first = m.lineNumber - m.before.length;
        while (
          start < m.before.length &&
          displayedAt(prev, first + start) === m.before[start]
        ) {
          savedChars += m.before[start].length + 3;
          start++;
        }
      }
      if (start < m.before.length)
        extra.before = start ? m.before.slice(start) : m.before;
    }
    if (m.after?.length) {
      const next = matches[i + 1];
      let end = m.after.length;
      if (share && next?.file === m.file && next.lineNumber > m.lineNumber) {
        while (
          m.lineNumber + end >= next.lineNumber &&
          displayedAt(next, m.lineNumber + end) === m.after[end - 1]
        ) {
          savedChars += m.after[end - 1].length + 3;
          end--;
        }
      }
      if (end)
        extra.after = end === m.after.length ? m.after : m.after.slice(0, end);
    }
    if (m.contextOmitted) extra.contextOmitted = m.contextOmitted;
    const hit: CompactHit = Object.keys(extra).length
      ? [m.lineNumber, m.line, extra]
      : [m.lineNumber, m.line];
    const list = byFile.get(m.file);
    if (list) list.push(hit);
    else byFile.set(m.file, [hit]);
  }
  // Sharing one short line can cost more than repeating it once the page
  // explains the overlap. Keep the original layout for these small cases.
  if (savedChars && savedChars <= CONTEXT_NOTE.length + 20)
    return packGrepPage(matches, false);
  return { hits: Object.fromEntries(byFile), shared: savedChars > 0 };
}

/**
 * Every distinct matched text as `[text, occurrences, first "file:line"]`,
 * sorted by text, or null when it would not summarise anything.
 *
 * Null when there is nothing to aggregate: a single distinct text (a literal
 * search, where every match IS the pattern), a set too varied to be an aggregate, or one no smaller than
 * the hits it summarises.
 */
export function distinctMatchSummary(
  distinct: Map<string, { count: number; at: string }>,
  totalMatches: number
): Array<[string, number, string]> | null {
  // One distinct text is no aggregate: it is the pattern's own text (a
  // literal search), and metadata.occurrences already counts it. Counting
  // every occurrence, rather than skipping those equal to the pattern, keeps
  // the counts true when case-insensitive matching finds foo and FOO.
  if (distinct.size <= 1 || distinct.size > MAX_DISTINCT_MATCHES) return null;
  if (distinct.size >= totalMatches) return null;
  return [...distinct.entries()]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([text, { count, at }]) => [text, count, at]);
}

/**
 * Ceilings that hold even when the caller sets no limit at all.
 *
 * Every match record carries its whole LINE, so a dense file multiplies two
 * unbounded quantities together: one 50,000-character line searched for a
 * character it repeats produced 50,000 records each holding that same 50,000
 * characters -- 2.5 GB of string, which threw `Invalid string length` out of
 * the response-budget `JSON.stringify` and failed the entire search with
 * `success: false, filesSearched: 0` after 5.3 s.
 *
 * THE CEILING IS ON THE LINE, NOT ON THE MATCH COUNT. Capping matches per file
 * was the first attempt and it was wrong: an existing test pins a file holding
 * 130,000 matches, and short lines at that count are perfectly fine. The line
 * text is what gets duplicated per match, so that is where the bound belongs.
 * A match record is a locator anyway; a 50,000-character line in one is a file
 * dump wearing a search result's clothes.
 */
const MAX_MATCH_LINE_CHARS = 2_000;

/**
 * A long matching line is returned as THIS MANY characters around the match.
 *
 * A 2,000-character prefix still put the match anywhere -- or nowhere -- in the
 * text returned. Observed live: a JSONL snapshot line matched on a term ~3 KB in,
 * and each "match" was 2,000 characters of YAML that did not contain it. A window
 * starting just before the match keeps the locator and drops the rest.
 */
const MATCH_WINDOW_BEFORE = 120;
const MATCH_WINDOW_AFTER = 280;

/**
 * `ignore` plus our own store -- unless the search was pointed INTO the store,
 * which is the one case where searching it is what was asked.
 */
export function withOwnStoreIgnored(
  ignore: string[],
  searchRoot: string
): string[] {
  const root = String(searchRoot || '').replace(/\\/g, '/');
  if (/(^|\/)\.token-optimizer(\/|$)/.test(root)) return ignore;
  return ignore.includes(OWN_STORE_IGNORE)
    ? ignore
    : [...ignore, OWN_STORE_IGNORE];
}

/** The text of `line` around a match at `index`, marked where it was cut. */
export function matchWindow(
  line: string,
  index: number,
  matchLength: number
): string {
  if (line.length <= MATCH_WINDOW_BEFORE + MATCH_WINDOW_AFTER) return line;
  const at = Math.max(0, Math.min(index, line.length));
  const start = Math.max(0, at - MATCH_WINDOW_BEFORE);
  const end = Math.min(
    line.length,
    Math.max(at + matchLength, at + MATCH_WINDOW_AFTER)
  );
  return (
    (start > 0 ? '...' : '') +
    line.slice(start, end) +
    (end < line.length ? '...' : '')
  );
}

/**
 * This product's own store, which is never a search target.
 *
 * `.token-optimizer/` holds the knowledge graph and its file snapshots, so a
 * search of a project returned matches from the snapshots -- one per indexed
 * copy of a file -- ahead of the real file. Observed live: `gcServer` over a
 * repository answered first with `.token-optimizer/wiki/snapshots.jsonl` lines,
 * each a multi-KB snapshot, and the real workflow hits sat behind an expand
 * handle. Appended to ANY ignore list, a caller's own included, because a caller
 * narrowing the ignore list for bin/obj is not asking to search our store.
 */
const OWN_STORE_IGNORE = '**/.token-optimizer/**';

/** The environment git runs in: ours, minus every GIT_* variable. */
export function gitEnvironment(
  env: NodeJS.ProcessEnv = process.env
): NodeJS.ProcessEnv {
  return Object.fromEntries(
    Object.entries(env).filter(([key]) => !/^GIT_/i.test(key))
  );
}

/** Untracked entries above this many are left to the walk rather than stat-ed. */
const MAX_UNTRACKED_TO_INSPECT = 50_000;

/** Runs git with options LAST (the windows-hide guard reads the final argument). */
function runGit(
  args: string[],
  timeoutMs: number,
  limitBytes: number
): Promise<{ code: number | null; stdout: Buffer } | null> {
  return new Promise((done) => {
    let settled = false;
    const finish = (value: { code: number | null; stdout: Buffer } | null) => {
      if (settled) return;
      settled = true;
      done(value);
    };
    try {
      // spawn, not execFile: execFile buffers stdout itself under a 1 MiB
      // default maxBuffer and killed git on large candidate lists (review on
      // #517). Bytes are counted here instead, against an explicit cap.
      // stdin and stderr IGNORED: an unread stderr pipe blocks git once it
      // fills (one warning per unreadable file), and the timeout then spends
      // the whole budget (review on #517). GIT_* variables inherited from the
      // caller (GIT_DIR, GIT_INDEX_FILE, ...) would point git at a different
      // repository than `-C`, so they are stripped.
      const child = spawn('git', args, {
        env: gitEnvironment(),
        stdio: ['ignore', 'pipe', 'ignore'],
        timeout: Math.max(1, timeoutMs),
        windowsHide: true,
      });
      const chunks: Buffer[] = [];
      let bytes = 0;
      child.stdout?.on('data', (chunk: Buffer) => {
        bytes += chunk.length;
        if (bytes > limitBytes) {
          child.kill();
          finish(null);
          return;
        }
        chunks.push(chunk);
      });
      child.on('error', () => finish(null));
      child.on('close', (code) =>
        finish({ code, stdout: Buffer.concat(chunks) })
      );
    } catch {
      finish(null);
    }
  });
}

/** Splits `git ... -z` output into entries; never trims, so spaces in names survive. */
const nulEntries = (stdout: Buffer): string[] =>
  stdout
    .toString('utf8')
    .split('\0')
    .filter((entry) => entry.length > 0);

/**
 * Build output the walk skips by default OUTSIDE a git checkout, where there is
 * no .gitignore to say what is generated. Inside one, .gitignore says it.
 */
export const BUILD_OUTPUT_IGNORE = [
  '**/bin/**',
  '**/obj/**',
  '**/target/**',
  '**/out/**',
  '**/coverage/**',
  '**/__pycache__/**',
  '**/.venv/**',
  '**/venv/**',
  '**/.gradle/**',
  '**/.next/**',
];

/** Ignored entries above this many keep only the directories among them. */
const MAX_IGNORED_GLOBS = 2_000;

/**
 * The files .gitignore excludes under `cwd`, as ignore globs relative to it, or
 * null when `cwd` is not inside a git checkout (or git cannot say).
 *
 * WHY THIS IS THE DEFAULT. Searching a .NET checkout read every gitignored
 * `bin/` and `obj/` -- 3 GB on AiDotNet -- because the default ignore list only
 * named node_modules, .git, dist and build. Measured there: 8-10 s for a
 * literal, against 1.8 s with build output skipped, and on a cold cache git
 * used the whole deadline (see the deadline split in grep()). git grep and
 * ripgrep both skip ignored files by default; `includeIgnored: true` reads them.
 *
 * `--directory` collapses an ignored directory to one `dir/` entry, so the list
 * stays short. Entries containing glob metacharacters are left out -- such a
 * path is searched, never wrongly skipped -- and both backends get the same
 * globs, so the walk and git still answer about the same files.
 */
/**
 * The hint for a zero that gitignored files explain. It names the ignored
 * DIRECTORY to pass as `path` rather than only `includeIgnored`: in a .NET
 * checkout includeIgnored also reads every bin/ and obj/ -- 3 GB on AiDotNet,
 * where it hit the deadline -- while naming src/Generated took 1.2 s.
 */
export function gitignoredHint(hits: string[], globs: string[]): string {
  const first = hits[0].replace(/\\/g, '/');
  const dir = globs
    .filter((glob) => glob.endsWith('/**'))
    .map((glob) => glob.slice(0, -2))
    .find((prefix) => first.startsWith(prefix));
  return (
    `No match outside gitignored paths, but ${hits.length} gitignored ` +
    `file(s) contain it, such as ${first}. ` +
    (dir
      ? `Pass path: "${dir.replace(/\/$/, '')}" to search there`
      : `Pass path: "${first}" to search it`) +
    `, or includeIgnored: true to search everything.`
  );
}

export async function isGitIgnored(
  cwd: string,
  target: string,
  timeoutMs: number
): Promise<boolean> {
  // Exit 0: ignored. 1: not ignored. 128 or a timeout: not a repository, or
  // git cannot say -- treated as not ignored, so the default stays in force.
  const checked = await runGit(
    ['-C', cwd, '-c', 'core.fsmonitor=', 'check-ignore', '-q', '--', target],
    timeoutMs,
    1024
  );
  return checked?.code === 0;
}

export async function gitIgnoredGlobs(
  cwd: string,
  timeoutMs: number
): Promise<string[] | null> {
  const listed = await runGit(
    [
      '-C',
      cwd,
      '-c',
      'core.quotePath=false',
      '-c',
      'core.fsmonitor=',
      'ls-files',
      '-o',
      '-i',
      '--exclude-standard',
      '--directory',
      '-z',
    ],
    timeoutMs,
    16 * 1024 * 1024
  );
  if (!listed || listed.code !== 0) return null;
  let entries = nulEntries(listed.stdout).filter(
    (entry) => !/[*?[\]{}()!]/.test(entry)
  );
  if (entries.length > MAX_IGNORED_GLOBS) {
    entries = entries.filter((entry) => entry.endsWith('/'));
  }
  return entries.map((entry) => (entry.endsWith('/') ? `${entry}**` : entry));
}

/** A file whose extension already says it is not text. */
function isBinaryType(filePath: string): boolean {
  try {
    return ['image', 'video', 'audio', 'binary', 'archive'].includes(
      detectFileType(filePath) || ''
    );
  } catch {
    return false;
  }
}

/** How much of a file's start is checked for a NUL byte. */
const BINARY_PROBE_BYTES = 8192;

/** Inspect a bounded prefix; .pdb and .so can also be ordinary text formats. */
async function hasBinaryPrefix(filePath: string): Promise<boolean> {
  const handle = await open(filePath, 'r');
  try {
    const probe = Buffer.allocUnsafe(BINARY_PROBE_BYTES);
    let total = 0;
    while (total < probe.length) {
      const { bytesRead } = await handle.read(
        probe,
        total,
        probe.length - total,
        total
      );
      if (bytesRead === 0) break;
      total += bytesRead;
    }
    return probe.subarray(0, total).includes(0);
  } finally {
    await handle.close();
  }
}

/**
 * The files under `opts.cwd` that contain a LITERAL pattern, per `git grep -l`,
 * or null when git cannot answer the same question the walk would.
 *
 * Same file set as the walk: tracked, untracked AND ignored files
 * (`--untracked --no-exclude-standard`), dotfiles included, with the walk's own
 * ignore globs passed as `:(exclude,glob)` pathspecs. Null -- the walk answers --
 * whenever git's answer could be SMALLER than the walk's (review on #517):
 *
 * - regex patterns and explicit `files` globs (dialects differ);
 * - `wholeWord` with a non-word first or last character (JS `\b` and `git -w`
 *   disagree there);
 * - case-insensitive non-ASCII patterns (git's `-i` folding depends on its
 *   regex backend and locale; JS folds regardless);
 * - any encoding but UTF-8 (git compares raw bytes);
 * - a submodule or a nested repository anywhere under `opts.cwd`, which
 *   `git grep --untracked` does not enter but the walk reads;
 * - a tracked or untracked symlink, which git grep skips and the walk follows;
 * - more than MAX_UNTRACKED_TO_INSPECT untracked entries to inspect.
 *
 * Runs with `core.fsmonitor=` so the searched repository's own config cannot
 * run a hook. TOKEN_OPTIMIZER_GREP_BACKEND=walk turns it off.
 */
export async function gitGrepCandidates(
  pattern: string,
  opts: {
    cwd: string;
    files: string[];
    regex: boolean;
    caseSensitive: boolean;
    wholeWord: boolean;
    skipBinary: boolean;
    ignore: string[];
    encoding?: string;
  },
  timeoutMs: number
): Promise<string[] | null> {
  if (opts.regex || !pattern) return null;
  if (opts.files.length !== 1 || opts.files[0] !== '**/*') return null;
  if (process.env.TOKEN_OPTIMIZER_GREP_BACKEND === 'walk') return null;
  if (opts.wholeWord && !/^\w[\s\S]*\w$|^\w$/.test(pattern)) return null;
  if (!opts.caseSensitive && /[^\x00-\x7F]/.test(pattern)) return null;
  const encoding = String(opts.encoding ?? 'utf-8').toLowerCase();
  if (encoding !== 'utf-8' && encoding !== 'utf8') return null;

  const deadline = Date.now() + timeoutMs;
  const left = () => Math.max(1, deadline - Date.now());
  const base = [
    '-C',
    opts.cwd,
    '-c',
    'core.quotePath=false',
    '-c',
    'core.fsmonitor=',
  ];
  const limit = 64 * 1024 * 1024;

  const excludes = opts.ignore.map((glob) => `:(exclude,glob)${glob}`);

  // Submodules (mode 160000) and tracked symlinks (mode 120000): git grep skips
  // both, and the walk reads them (review on #517).
  const staged = await runGit([...base, 'ls-files', '-s', '-z'], left(), limit);
  if (!staged || staged.code !== 0) return null;
  if (
    nulEntries(staged.stdout).some(
      (entry) => entry.startsWith('160000 ') || entry.startsWith('120000 ')
    )
  )
    return null;

  // Untracked entries WITHOUT --directory, under the walk's own excludes. A
  // nested repository then appears as its own `dir/` entry at any depth --
  // with --directory only the outermost untracked directory was listed, so
  // third_party/libfoo/.git went unseen (review on #517) -- and every
  // untracked file is listed, so untracked symlinks can be found by lstat.
  const others = await runGit(
    [...base, 'ls-files', '-o', '-z', '--', '.', ...excludes],
    left(),
    limit
  );
  if (!others || others.code !== 0) return null;
  const untracked = nulEntries(others.stdout);
  if (untracked.some((entry) => entry.endsWith('/'))) return null;
  if (untracked.length > MAX_UNTRACKED_TO_INSPECT) return null;
  for (let i = 0; i < untracked.length; i += 256) {
    const slice = untracked.slice(i, i + 256);
    const links = await Promise.all(
      slice.map((entry) =>
        lstat(resolve(opts.cwd, entry)).then(
          (stats) => stats.isSymbolicLink(),
          () => false
        )
      )
    );
    if (links.some(Boolean)) return null;
  }

  const binaryExcludes = opts.skipBinary
    ? KNOWN_BINARY_EXTENSIONS.map((ext) => `:(exclude,glob,icase)**/*.${ext}`)
    : [];
  if (opts.skipBinary) {
    // Protein coordinates and linker scripts share suffixes with binary artifacts.
    // Probe only those ambiguous candidates before native grep reads their bodies.
    const ambiguous = await runGit(
      [
        ...base,
        'ls-files',
        '-c',
        '-o',
        '-z',
        '--',
        ':(glob,icase)**/*.pdb',
        ':(glob,icase)**/*.so',
        ...excludes,
      ],
      left(),
      limit
    );
    if (!ambiguous || ambiguous.code !== 0) return null;
    const files = [...new Set(nulEntries(ambiguous.stdout))];
    for (let i = 0; i < files.length; i += 16) {
      if (Date.now() >= deadline) return null;
      const headers = await Promise.all(
        files.slice(i, i + 16).map(async (file) => {
          try {
            return (await hasBinaryPrefix(resolve(opts.cwd, file)))
              ? file
              : null;
          } catch {
            return null;
          }
        })
      );
      for (const file of headers)
        if (file !== null) binaryExcludes.push(`:(exclude,literal)${file}`);
    }
  }

  const grep = await runGit(
    [
      ...base,
      'grep',
      '-l',
      '-z',
      '--untracked',
      '--no-exclude-standard',
      '-F',
      // ALWAYS -a: -I trusts .gitattributes (`*.svg binary`, `-diff`) and so
      // skipped text files the walk searches (review on #517). Every candidate
      // still goes through the walk's own binary check in passesFilters.
      '-a',
      ...(opts.caseSensitive ? [] : ['-i']),
      ...(opts.wholeWord ? ['-w'] : []),
      '-e',
      pattern,
      '--',
      '.',
      ...excludes,
      ...binaryExcludes,
    ],
    left(),
    limit
  );
  // 0: matches; 1: none -- both are answers. Anything else (128: not a
  // repository, a timeout's kill, git missing) is git declining.
  if (!grep || (grep.code !== 0 && grep.code !== 1)) return null;
  return nulEntries(grep.stdout).map((file) => resolve(opts.cwd, file));
}

export interface GrepMatch {
  file: string; // File path
  lineNumber: number; // 1-based line number
  column?: number; // 0-based column of the first occurrence (optional)
  columns?: number[]; // Every occurrence's column, when the line has several
  line: string; // The matched line
  match?: string; // The matched text, when it differs from the pattern
  before?: string[]; // Context lines before match
  after?: string[]; // Context lines after match
  /** Context lines dropped so a lone hit fits the response budget. */
  contextOmitted?: number;
}

export interface SmartGrepOptions {
  // Search scope
  /**
   * Directory to search. The natural name for it, and the one the hook's
   * refusal message leads callers to pass; takes precedence over `cwd`.
   */
  path?: string;
  cwd?: string; // Working directory (default: process.cwd())
  files?: string[]; // Specific files to search (glob patterns)

  // Pattern options
  caseSensitive?: boolean; // Case-sensitive search (default: false)
  wholeWord?: boolean; // Match whole words only (default: false)
  regex?: boolean; // Treat pattern as regex (default: false)

  // File filtering
  extensions?: string[]; // Search only these extensions
  excludeExtensions?: string[]; // Exclude these extensions
  skipBinary?: boolean; // Skip binary files (default: true)
  ignore?: string[]; // Patterns to ignore (default: node_modules, .git)
  /**
   * Also search files .gitignore excludes (default: false). Inside a git
   * checkout they are skipped, as git grep and ripgrep skip them; outside one,
   * BUILD_OUTPUT_IGNORE joins the default ignore list instead.
   */
  includeIgnored?: boolean;

  // Output options
  includeContext?: boolean; // Include before/after context (default: false)
  contextBefore?: number; // Lines before match (default: 0)
  contextAfter?: number; // Lines after match (default: 0)
  includeColumn?: boolean; // Include column number (default: false)
  maxMatchesPerFile?: number; // Max matches per file (default: unlimited)

  // Result options
  limit?: number; // Maximum total matches to return
  offset?: number; // Skip first N matches (default: 0)
  filesWithMatches?: boolean; // Only return filenames, not matches (default: false)
  count?: boolean; // Only return match counts (default: false)

  // Cache options
  /**
   * Serve a previously cached result for the same query.
   *
   * DEFAULT FALSE, and the default is the point. A cached search is keyed on
   * the query, and a query does not describe the tree it ran against: create,
   * edit or delete a matching file and the cached answer is simply wrong.
   * Measured live -- a file created between two identical searches did not
   * appear in the second.
   *
   * Enabling it says "nothing outside this server is changing these files",
   * which only the caller can know. Writes made THROUGH this server are
   * handled either way: they bump a generation counter that forms part of the
   * key, so our own edits always invalidate.
   */
  useCache?: boolean;
  ttl?: number; // Cache TTL in seconds (default: 300)

  // Performance options
  maxFileSize?: number; // Skip files larger than this (bytes)
  /**
   * Wall-clock budget for discovery AND reading, in ms.
   *
   * Defaults to TOKEN_OPTIMIZER_TRAVERSAL_DEADLINE_MS, then to 10 s. The
   * search returns what it found and says it was cut short, rather than
   * running until the caller's own tool timeout kills it.
   */
  deadlineMs?: number;
  encoding?: BufferEncoding; // File encoding (default: utf-8)
}

export interface SmartGrepResult {
  success: boolean;
  pattern: string;
  metadata: {
    totalMatches: number; // Matching lines
    /** Occurrences, when a line held the pattern more than once. */
    occurrences?: number;
    filesSearched: number;
    /**
     * True when a BOUND stopped the search, so the tree was not fully
     * covered. Distinct from `truncated`, which only means more matches
     * exist than this page returned.
     */
    searchTruncated?: boolean;
    /** Which bound stopped it: a result cap, or the wall-clock deadline. */
    searchTruncatedBy?: TruncationReason;
    /** What to do about it, in the caller's terms. */
    searchNote?: string;
    contextNote?: string;
    filesWithMatches: number;
    returnedMatches: number;
    truncated: boolean;
    tokensSaved: number;
    tokenCount: number;
    originalTokenCount: number;
    compressionRatio: number;
    duration: number;
    cacheHit: boolean;
    savingsClassification?: 'unmeasured';
    savingsReason?: string;
  };
  matches?: GrepMatch[]; // Matches (if not filesWithMatches or count mode)
  /**
   * Every distinct matched text, `[text, occurrences, first "file:line"]`, when
   * this page does not show every hit and the texts aggregate (see
   * distinctMatchSummary). It answers "which X are there" without paging.
   */
  distinct?: Array<[string, number, string]>;
  files?: string[]; // Files with matches (if filesWithMatches mode)
  /**
   * Match counts per file, when `count` is set.
   *
   * A Record rather than a Map on purpose: this crosses a JSON boundary, and a
   * Map serialises to `{}`. The type used to say Map, which was accurate about
   * the value and wrong about what the caller received.
   */
  counts?: Record<string, number>;
  /**
   * Set only when a literal search found nothing that a regex search would
   * have found.
   *
   * `pattern` is matched literally unless `regex: true`, so an alternation or a
   * character class silently means nothing and the caller gets
   * `{ success: true, totalMatches: 0, filesSearched: 7 }` -- indistinguishable
   * from a thorough search of a tree that does not contain the term. That zero
   * reads as evidence of absence and gets acted on as such.
   *
   * Deliberately narrow. It requires all three of: literal mode, zero matches,
   * and a pattern that WOULD have matched as a regex. A hint on every empty
   * result would be noise, and a caller who learns to ignore it is no better
   * off than one who never saw it.
   */
  hint?: string;
  error?: string;
}

/**
 * True when a group that already contains a quantifier is itself quantified.
 *
 * `(a+)+`, `(x*)*`, `(ab+){2,}` -- the classic catastrophic-backtracking shape,
 * where the engine has exponentially many ways to split the same input.
 *
 * DELIBERATELY CONSERVATIVE AND DELIBERATELY CRUDE. It is a gate on offering an
 * optional hint, not a security boundary: a false positive costs one hint, and
 * refusing to guess is the safe direction. A real answer needs a parser, and a
 * parser here would be a larger thing to get wrong than the problem it solves.
 *
 * Escaped parens and escaped quantifiers are stripped first, so `\(a\+\)` --
 * which is literal text, not a group -- does not read as one.
 */
function hasNestedQuantifier(pattern: string): boolean {
  const bare = pattern.replace(/\\./g, '');
  return /\([^()]*[*+]\)[*+{]|\([^()]*\{\d+,?\d*\}[^()]*\)[*+{]/.test(bare);
}

export class SmartGrepTool {
  constructor(
    private cache: CacheEngine,
    private tokenCounter: TokenCounter,
    private metrics: MetricsCollector
  ) {}

  /**
   * Smart grep with match-only output and context control
   */
  async grep(
    pattern: string,
    options: SmartGrepOptions = {}
  ): Promise<SmartGrepResult> {
    const startTime = Date.now();

    // `path` FIRST, and it is not a cosmetic alias.
    //
    // The hook refuses the built-in Grep and names this tool as the
    // replacement, so callers pass the one argument that describes a search:
    // where to look. `path` was undeclared, and an undeclared field that is
    // not a near miss of a declared one is discarded silently -- so `cwd` fell
    // back to process.cwd(), which for an MCP server is its own launch
    // directory. Measured: every "scoped" search actually walked 676,875 files
    // across the whole home directory, for 65 seconds, and answered about the
    // wrong tree.
    //
    // Assigning it straight to `cwd` then broke the OTHER reading of `path`: a
    // single FILE became the search root, and the default `['**/*']` cannot
    // match inside a file, so a file-scoped search reported success with zero
    // matches. `resolveSearchScope` handles both readings, and reports a path
    // that does not exist rather than answering zero for it.
    try {
      const scope = resolveSearchScope(
        options.path,
        options.cwd,
        process.cwd()
      );

      // Default options
      const opts: Required<SmartGrepOptions> = {
        cwd: scope.cwd,
        path: options.path ?? '',
        // A caller's explicit `files` wins over the one derived from `path`, so
        // `path` narrows the scope rather than overriding a stated filter.
        files: options.files ?? scope.files ?? ['**/*'],
        caseSensitive: options.caseSensitive ?? false,
        wholeWord: options.wholeWord ?? false,
        regex: options.regex ?? false,
        extensions: options.extensions ?? [],
        excludeExtensions: options.excludeExtensions ?? [
          '.min.js',
          '.map',
          '.lock',
        ],
        skipBinary: options.skipBinary ?? true,
        ignore: withOwnStoreIgnored(
          options.ignore ?? [
            '**/node_modules/**',
            '**/.git/**',
            '**/dist/**',
            '**/build/**',
          ],
          scope.cwd
        ),
        includeContext: options.includeContext ?? false,
        contextBefore: options.contextBefore ?? 0,
        contextAfter: options.contextAfter ?? 0,
        includeColumn: options.includeColumn ?? false,
        maxMatchesPerFile: options.maxMatchesPerFile ?? Infinity,
        limit: options.limit ?? Infinity,
        offset: options.offset ?? 0,
        filesWithMatches: options.filesWithMatches ?? false,
        count: options.count ?? false,
        useCache: options.useCache ?? false,
        ttl: options.ttl ?? 300,
        maxFileSize: options.maxFileSize ?? 10 * 1024 * 1024, // 10MB default
        deadlineMs: traversalDeadlineMs(options.deadlineMs),
        encoding: options.encoding ?? 'utf-8',
        includeIgnored: options.includeIgnored ?? false,
      };

      // What .gitignore excludes is skipped by default -- see gitIgnoredGlobs.
      // Outside a checkout there is no .gitignore, so the common build-output
      // directories join the DEFAULT list (a caller's own list is theirs).
      // The ignore list before .gitignore joined it: what a zero answer is
      // re-probed against, for the hint below.
      const ignoreBeforeGitignore = opts.ignore;
      let skippedGitignored = false;
      let gitignoredGlobs: string[] = [];
      if (!opts.includeIgnored) {
        const budget = Math.max(1, Math.floor(opts.deadlineMs / 4));
        // A path the caller NAMED is searched even when it is gitignored:
        // naming it is the request (review on #520). Inside an ignored
        // directory git lists `./`, which would exclude everything.
        const named = options.path
          ? await isGitIgnored(opts.cwd, scope.file ?? '.', budget)
          : false;
        const ignored = named ? null : await gitIgnoredGlobs(opts.cwd, budget);
        if (ignored) {
          opts.ignore = [...opts.ignore, ...ignored];
          skippedGitignored = ignored.length > 0;
          gitignoredGlobs = ignored;
        } else if (!named && !options.ignore)
          opts.ignore = [...opts.ignore, ...BUILD_OUTPUT_IGNORE];
      }

      // Check cache first
      const shareContext =
        process.env.TOKEN_OPTIMIZER_SHARE_GREP_CONTEXT === '1';
      const cacheKey = generateCacheKey('grep', {
        measurementContract: 4,
        shareContext,
        pattern,
        options: opts,
        // Any write through this server invalidates every cached search.
        fsGeneration: fsGeneration(),
      });

      if (opts.useCache) {
        const cached = this.cache.get(cacheKey);
        if (cached) {
          const result = JSON.parse(cached.toString()) as SmartGrepResult;
          result.metadata.cacheHit = true;

          const duration = Date.now() - startTime;
          this.metrics.record({
            operation: 'smart_grep',
            duration,
            inputTokens: result.metadata.tokenCount,
            outputTokens: 0,
            cachedTokens: result.metadata.originalTokenCount,
            savedTokens: result.metadata.tokensSaved,
            success: true,
            cacheHit: true,
          });

          return result;
        }
      }

      // Build search pattern
      const searchPattern = this.buildPattern(pattern, opts);

      // ONE BUDGET FOR THE WHOLE CALL: discovery and reading share it, because
      // the bound a caller cares about is on the tool, not on its phases.
      const expiresAt = startTime + opts.deadlineMs;
      const remainingMs = () => Math.max(1, expiresAt - Date.now());
      let searchTruncatedBy: TruncationReason | undefined;

      // DISCOVERY IS STREAMED INTO THE READ, not completed before it.
      //
      // Collecting every path first meant a `limit: 5` grep still paid for
      // enumerating the whole tree: measured on 12,000 files, 5,985 ms against
      // 10,266 ms exhaustive, for five matches that were all in the first
      // handful of files. The issue asks for the cap to "short-circuit
      // traversal, not post-filter a full enumeration", and only reading as
      // paths arrive delivers that -- the decision to stop comes from matches
      // found, which cannot be known until files are actually read.
      const streamState: StreamState = { truncated: false };

      /**
       * Path-and-stat filters, applied per file as it arrives.
       *
       * `probeContent: false` skips the NUL-byte prefix probe and leaves it to a
       * caller that reads the whole file next anyway (see the search loop):
       * probing opened every file a second time.
       */
      const passesFilters = async (
        file: string,
        { probeContent = true }: { probeContent?: boolean } = {}
      ): Promise<boolean> => {
        try {
          if (opts.extensions.length > 0) {
            const hasAllowedExt = opts.extensions.some((ext) =>
              file.endsWith(ext)
            );
            if (!hasAllowedExt) return false;
          }

          const hasExcludedExt = opts.excludeExtensions.some((ext) =>
            file.endsWith(ext)
          );
          if (hasExcludedExt) return false;

          const stats = statSync(file);
          if (stats.size > opts.maxFileSize) return false;

          if (opts.skipBinary) {
            if (isBinaryType(file)) return false;
            if (probeContent && (await this.isBinaryFile(file))) return false;
          }

          return true;
        } catch {
          return false;
        }
      };

      // Counted as files are actually opened, NOT as they are discovered.
      // A run that stops at a bound would otherwise report having searched
      // files it never read -- coverage it did not have, which is the same
      // confident-wrong-answer shape this tool family keeps producing.
      let filesSearched = 0;

      // Stop reading once the caller's page is filled. There is no sort here,
      // so the first N matches in walk order ARE the first N -- unlike
      // smart_glob, where a cap could silently reorder a sorted answer.
      const matchCap = Number.isFinite(opts.limit)
        ? opts.offset + opts.limit
        : Infinity;

      // Search files
      const allMatches: GrepMatch[] = [];
      const filesWithMatches = new Set<string>();
      const matchCounts = new Map<string, number>();
      // Occurrences across all files; totalMatches counts matching LINES.
      let occurrences = 0;
      // Each distinct matched text, its occurrence count and where it first
      // appeared. Stops growing past MAX_DISTINCT_MATCHES, which marks the
      // set as too varied to be an aggregate.
      const distinctTexts = new Map<string, { count: number; at: string }>();

      // Would this pattern have matched as a regex? One test per FILE, not per
      // line, and abandoned the moment it answers yes -- the question is
      // whether any match exists at all, so counting them would cost more and
      // say no more.
      const regexProbe = this.buildRegexProbe(pattern, opts);
      let regexWouldMatch = false;

      // IN A GIT CHECKOUT, GIT FINDS THE CANDIDATE FILES. The JS walk stats and
      // reads every file in the tree; on a 5,000-file .NET repository it hit the
      // 10 s deadline and returned a possibly-incomplete answer, where `git grep`
      // lists the files containing the pattern in under a second. Candidates
      // only: every candidate still goes through the same filters and the same
      // per-line matching below, so the answer is the walk's answer, faster. Null
      // (regex, explicit globs, not a repository, git missing or failing) keeps
      // the walk exactly as it was.
      //
      // HALF THE REMAINING BUDGET, not all of it. When git used the whole
      // deadline and declined, the walk it falls back to started with none
      // left and the search answered 0 matches over 0 files -- measured on
      // AiDotNet with a cold cache. The walk now always keeps half.
      const candidates = await gitGrepCandidates(
        pattern,
        opts,
        Math.max(1, Math.floor(remainingMs() / 2))
      );
      const fileSource = (filePattern: string): AsyncIterable<string> =>
        candidates
          ? (async function* () {
              yield* candidates;
            })()
          : boundedGlobStream(
              filePattern,
              {
                cwd: opts.cwd,
                absolute: true,
                ignore: opts.ignore,
                nodir: true,
                deadlineMs: remainingMs(),
                // `.github/`, `.claude/`, `.husky/` and every dotfile are ordinary
                // project content, but glob skips anything dot-prefixed unless told
                // otherwise -- so every CI workflow in the repository was invisible.
                // Measured: searching a tree returned 0 matches over 654 files while
                // reporting success, and naming `.github` explicitly in `path`
                // returned 7 matches in 4 files. What is excluded stays the ignore
                // list's job.
                dot: true,
              },
              streamState
            );

      for (const filePattern of candidates ? ['**/*'] : opts.files) {
        if (searchTruncatedBy) break;
        for await (const file of fileSource(filePattern)) {
          if (Date.now() >= expiresAt) {
            searchTruncatedBy = 'deadline';
            break;
          }
          if (allMatches.length >= matchCap) {
            searchTruncatedBy = 'cap';
            break;
          }
          if (!(await passesFilters(file, { probeContent: false }))) continue;
          try {
            // ONE READ PER FILE (2026-11-07). The binary probe used to open the
            // file separately -- an async open, read and close, three awaits
            // per file -- before this read opened it again. On 2,000 one-byte
            // files that was ~1.3 ms a file, most of it idle between awaits,
            // and enough under a loaded test run to time out a 5 s test. The
            // probe is the same one hasBinaryPrefix applies: a NUL in the first
            // BINARY_PROBE_BYTES.
            const raw = readFileSync(file);
            if (
              opts.skipBinary &&
              raw.subarray(0, BINARY_PROBE_BYTES).includes(0)
            )
              continue;
            filesSearched++;
            const content = raw.toString(opts.encoding);
            const lines = content.split(/\r?\n/);
            const fileMatches: GrepMatch[] = [];

            // PER LINE, because that is how the search itself matches.
            //
            // Testing whole file contents disagreed with the search in both
            // directions: `^TOKEN$` is false against a multi-line string -- `^`
            // and `$` anchor to the ends of the WHOLE string without the `m`
            // flag -- so the hint went missing for exactly the anchored patterns
            // someone reaching for regex is most likely to write; and a pattern
            // spanning a newline matched the file while matching no line, which
            // would have promised a `regex: true` result that does not exist.
            if (
              regexProbe &&
              !regexWouldMatch &&
              lines.some((l) => regexProbe.test(l))
            ) {
              regexWouldMatch = true;
            }

            let fileOccurrences = 0;
            for (let i = 0; i < lines.length; i++) {
              const line = lines[i];
              const matches = [...line.matchAll(searchPattern)];
              if (matches.length === 0) continue;
              if (fileMatches.length >= opts.maxMatchesPerFile) break;
              fileOccurrences += matches.length;
              // Every occurrence, not just the line's first: on
              // `settings.A or settings.B` the record keeps only A, and an
              // aggregate built from records would silently miss B.
              for (const m of matches) {
                const seen = distinctTexts.get(m[0]);
                if (seen) seen.count += 1;
                else if (distinctTexts.size <= MAX_DISTINCT_MATCHES)
                  distinctTexts.set(m[0], {
                    count: 1,
                    at: `${relative(opts.cwd, file)}:${i + 1}`,
                  });
              }

              // ONE RECORD PER LINE, as grep prints one. A record per
              // occurrence sent a line holding the pattern twice back twice,
              // full text each time: 4 of 18 records on one AiDotNet search.
              const [match] = matches;
              {
                const grepMatch: GrepMatch = {
                  file: relative(opts.cwd, file),
                  lineNumber: i + 1, // 1-based
                  // A match record is a LOCATOR, not a file dump. An
                  // unbounded line here is what turned dense matches into
                  // gigabytes of duplicated text.
                  line: matchWindow(line, match.index ?? 0, match[0].length),
                  // Only when it says something: for a literal search the
                  // matched text IS the pattern, on every record.
                  ...(match[0] !== pattern ? { match: match[0] } : {}),
                };

                // Add column if requested: every occurrence on the line.
                if (opts.includeColumn && match.index !== undefined) {
                  grepMatch.column = match.index;
                  if (matches.length > 1) {
                    grepMatch.columns = matches.map((m) => m.index ?? 0);
                  }
                }

                // Add context if requested
                if (opts.includeContext) {
                  // Capped like the match line: context is the same text
                  // duplicated per match, and it had no bound at all.
                  const capped = (l: string) =>
                    l.length > MAX_MATCH_LINE_CHARS
                      ? l.slice(0, MAX_MATCH_LINE_CHARS) + '...'
                      : l;
                  if (opts.contextBefore > 0) {
                    const start = Math.max(0, i - opts.contextBefore);
                    grepMatch.before = lines.slice(start, i).map(capped);
                  }
                  if (opts.contextAfter > 0) {
                    const end = Math.min(
                      lines.length,
                      i + opts.contextAfter + 1
                    );
                    grepMatch.after = lines.slice(i + 1, end).map(capped);
                  }
                }

                fileMatches.push(grepMatch);
              }
            }

            if (fileMatches.length > 0) {
              filesWithMatches.add(relative(opts.cwd, file));
              // Occurrences, as count mode has always reported them.
              matchCounts.set(relative(opts.cwd, file), fileOccurrences);
              occurrences += fileOccurrences;
              appendAll(allMatches, fileMatches);
            }
          } catch {
            // Skip files we can't read
            continue;
          }
        }
        if (streamState.truncated && !searchTruncatedBy) {
          searchTruncatedBy = streamState.truncatedBy;
        }
      }

      // Counts and filename lists describe all discovered matches, independent of hit pagination.
      const totalMatches = allMatches.length;
      const includeHits = !opts.count && !opts.filesWithMatches;
      let paginatedMatches = includeHits
        ? allMatches.slice(opts.offset, opts.offset + opts.limit)
        : [];

      // A HARD CEILING ON THE RESPONSE, because this tool's whole promise is
      // that it "caps and deduplicates results before they reach the context
      // window" -- the words the hook uses when it REFUSES the built-in Grep
      // and sends the caller here.
      //
      // It did not cap anything: `limit` defaults to Infinity, so a broad
      // search with context returned every match. Measured on this repository:
      // one `grep 'export function' src/**/*.ts` produced a 481,578-token
      // response -- more than twice a 200k context window, from the tool whose
      // entire purpose is preventing exactly that.
      //
      // The budget is enforced on the SERIALISED result, since that is what the
      // caller pays for, and whatever is dropped is reported rather than
      // silently discarded.
      // A zero that .gitignore explains: re-probe, with git, only the files the
      // gitignore exclusion skipped. Literal patterns only -- gitGrepCandidates
      // declines anything else -- so a regex zero never gets this hint.
      let ignoredHits: string[] = [];
      if (totalMatches === 0 && skippedGitignored && !searchTruncatedBy) {
        const everywhere = await gitGrepCandidates(
          pattern,
          // Build output stays excluded: on AiDotNet it is 3 GB, and the probe
          // is for gitignored SOURCE such as src/Generated/.
          {
            ...opts,
            ignore: [...ignoreBeforeGitignore, ...BUILD_OUTPUT_IGNORE],
          },
          Math.max(1, Math.floor(opts.deadlineMs / 4))
        );
        // The caller's extension, size and binary filters still apply, or the
        // hint names a file that following it would not search.
        ignoredHits = [];
        for (const file of everywhere ?? []) {
          if (await passesFilters(file)) ignoredHits.push(file);
        }
      }

      const result: SmartGrepResult = {
        success: true,
        pattern,
        metadata: {
          totalMatches,
          ...(occurrences > totalMatches ? { occurrences } : {}),
          filesSearched,
          ...(searchTruncatedBy
            ? {
                searchTruncated: true,
                searchTruncatedBy,
                searchNote:
                  searchTruncatedBy === 'deadline'
                    ? `Search stopped at the ${opts.deadlineMs}ms deadline after reading ${filesSearched} file(s), so files were left unsearched and matches may be missing. Narrow \`path\`/\`files\`, or raise TOKEN_OPTIMIZER_TRAVERSAL_DEADLINE_MS.`
                    : `Search stopped once ${matchCap} match(es) were collected, so files were left unsearched. Raise \`limit\` to search further.`,
              }
            : {}),
          filesWithMatches: filesWithMatches.size,
          returnedMatches: 0,
          truncated: false,
          tokensSaved: 0,
          tokenCount: 0,
          originalTokenCount: 0,
          compressionRatio: 1,
          duration: 0,
          cacheHit: false,
          savingsClassification: 'unmeasured',
          savingsReason:
            'No comparable unoptimized grep response was materialized; repository bytes scanned are not model-context tokens.',
        },
        // A zero that would not have been a zero. See SmartGrepResult.hint:
        // this fires only when the search was literal, found nothing, and the
        // pattern matches as a regex -- so it never contradicts a real result
        // and never fires on a genuinely absent term.
        ...(totalMatches === 0 && regexWouldMatch
          ? {
              hint:
                `No literal match for "${pattern}", but it matches as a regular ` +
                `expression. Patterns are literal unless you pass regex: true.`,
            }
          : ignoredHits.length > 0
            ? {
                // Gitignored is not always build output: AiDotNet keeps 4,115
                // generated .cs files under a gitignored src/Generated/, and a
                // bare zero there reads as "the symbol does not exist". Only
                // when the pattern IS in an ignored file: a hint on every empty
                // search in a checkout would be noise (review on #520).
                hint: gitignoredHint(
                  ignoredHits.map((hit) => relative(opts.cwd, hit)),
                  gitignoredGlobs
                ),
              }
            : {}),
      };

      // Include the fields dispatch retains beside hits. Reserve enough decimal digits for
      // counters assigned after fitting and for a later cache hit's duration.
      const metadataBound = {
        ...result.metadata,
        returnedMatches: Number.MAX_SAFE_INTEGER,
        tokenCount: Number.MAX_SAFE_INTEGER,
        originalTokenCount: Number.MAX_SAFE_INTEGER,
        duration: Number.MAX_SAFE_INTEGER,
      };
      // Fit without sharing, preserving the raw API and cached page budget.
      const wireSize = (
        page: ReturnType<typeof packGrepPage>,
        alongside: object
      ) =>
        this.tokenCounter.count(
          JSON.stringify({
            ...result,
            metadata: page.shared
              ? { ...metadataBound, contextNote: CONTEXT_NOTE }
              : metadataBound,
            ...alongside,
            hits: page.hits,
          })
        ).tokens;
      const pageSize = (matches: GrepMatch[], alongside: object = {}) =>
        wireSize(packGrepPage(matches, false), alongside);

      if (pageSize([]) > MAX_RESPONSE_TOKENS) {
        // The full pattern still drives the search; only its echo and optional hint need to fit.
        if (result.pattern.length > 512)
          result.pattern = result.pattern.slice(0, 512) + '…';
        if (result.hint && result.hint.length > 512)
          result.hint = result.hint.slice(0, 512) + '…';
      }

      let budgetTruncated = false;
      const trimTo = (budget: number, alongside: object = {}) => {
        while (paginatedMatches.length > 1) {
          // Measured on the shape the caller actually receives over MCP.
          // Sizing the verbose record form trimmed the page to a fraction of
          // what the budget allows on the wire.
          const size = pageSize(paginatedMatches, alongside);
          if (size <= budget) break;
          // Drop the tail proportionally rather than one at a time, so a huge
          // result set converges in a few passes instead of thousands.
          const keep = Math.max(
            1,
            Math.floor(paginatedMatches.length * Math.min(0.9, budget / size))
          );
          paginatedMatches = paginatedMatches.slice(0, keep);
          budgetTruncated = true;
        }
      };
      if (includeHits) trimTo(MAX_RESPONSE_TOKENS);

      if (paginatedMatches.length === 1) {
        const only = paginatedMatches[0];
        const before = only.before ?? [];
        const after = only.after ?? [];
        const total = before.length + after.length;
        let fitted = only;
        let size = pageSize([fitted]);
        let keep = total;
        while (size > MAX_RESPONSE_TOKENS && keep > 0) {
          keep = Math.floor(keep * Math.min(0.9, MAX_RESPONSE_TOKENS / size));
          const keepBefore = Math.min(
            before.length,
            Math.round((keep * before.length) / total)
          );
          const keepAfter = Math.min(after.length, keep - keepBefore);
          fitted = {
            ...only,
            before: before.slice(before.length - keepBefore),
            after: after.slice(0, keepAfter),
            contextOmitted: total - keepBefore - keepAfter,
          };
          size = pageSize([fitted]);
        }
        // A regex can match the entire line. Even with no context it can exceed the budget.
        let chars = only.line.length;
        while (size > MAX_RESPONSE_TOKENS && chars > 0) {
          chars = Math.floor(chars * Math.min(0.9, MAX_RESPONSE_TOKENS / size));
          fitted = {
            ...fitted,
            line:
              only.line.slice(0, chars) +
              `… [${only.line.length - chars} characters omitted]`,
          };
          size = pageSize([fitted]);
        }
        if (fitted !== only || size > MAX_RESPONSE_TOKENS) {
          // An unusually large path or list of column positions may itself exceed the ceiling.
          paginatedMatches = size <= MAX_RESPONSE_TOKENS ? [fitted] : [];
          budgetTruncated = true;
        }
      }

      const truncated =
        includeHits &&
        (budgetTruncated ||
          totalMatches > paginatedMatches.length + opts.offset);

      // The aggregate, when the page could not show every hit. It shares the
      // response budget rather than adding to it: the page is re-trimmed with
      // the summary measured alongside it, so the two together stay within
      // MAX_RESPONSE_TOKENS.
      let distinct: Array<[string, number, string]> | null = null;
      if (truncated) {
        distinct = distinctMatchSummary(distinctTexts, totalMatches);
        const distinctTokens = distinct
          ? this.tokenCounter.count(JSON.stringify(distinct)).tokens
          : 0;
        if (distinctTokens > MAX_DISTINCT_TOKENS) distinct = null;
        else if (distinct) {
          const pageWithoutSummary = paginatedMatches;
          trimTo(MAX_RESPONSE_TOKENS, { distinct });
          // trimTo never drops the last hit. If that one hit (with requested
          // context) plus the summary still exceeds the budget, the summary
          // goes and the page it displaced comes back: the hits are what was
          // asked for.
          const combined = pageSize(paginatedMatches, { distinct });
          if (combined > MAX_RESPONSE_TOKENS) {
            distinct = null;
            paginatedMatches = pageWithoutSummary;
          }
        }
      }

      let payload: object;
      if (opts.count) {
        result.counts = Object.fromEntries(matchCounts);
        if (opts.filesWithMatches) result.files = Array.from(filesWithMatches);
        payload = { counts: result.counts };
      } else if (opts.filesWithMatches) {
        result.files = Array.from(filesWithMatches);
        payload = { files: result.files };
      } else {
        const alongside = distinct ? { distinct } : {};
        let page = packGrepPage(paginatedMatches, shareContext);
        if (page.shared) {
          // Repeated whitespace can be cheaper than the overlap note.
          const original = packGrepPage(paginatedMatches, false);
          if (wireSize(page, alongside) < wireSize(original, alongside))
            result.metadata.contextNote = CONTEXT_NOTE;
          else page = original;
        }
        result.matches = paginatedMatches;
        if (distinct) result.distinct = distinct;
        result.metadata.returnedMatches = paginatedMatches.length;
        payload = { hits: page.hits, ...alongside };
      }
      result.metadata.truncated = truncated;
      const resultTokens = this.tokenCounter.count(
        JSON.stringify(payload)
      ).tokens;
      result.metadata.tokenCount = resultTokens;
      result.metadata.originalTokenCount = resultTokens;

      // Cache result
      if (opts.useCache) {
        const resultString = JSON.stringify(result);
        const resultSize = Buffer.from(resultString, 'utf-8').length;
        this.cache.set(cacheKey, resultString, resultSize, resultSize);
      }

      // Record metrics
      const duration = Date.now() - startTime;
      result.metadata.duration = duration;

      this.metrics.record({
        operation: 'smart_grep',
        duration,
        inputTokens: resultTokens,
        outputTokens: 0,
        cachedTokens: 0,
        savedTokens: result.metadata.tokensSaved,
        success: true,
        cacheHit: false,
      });

      return result;
    } catch (error) {
      const duration = Date.now() - startTime;

      this.metrics.record({
        operation: 'smart_grep',
        duration,
        inputTokens: 0,
        outputTokens: 0,
        cachedTokens: 0,
        savedTokens: 0,
        success: false,
        cacheHit: false,
      });

      return {
        success: false,
        pattern,
        metadata: {
          totalMatches: 0,
          filesSearched: 0,
          filesWithMatches: 0,
          returnedMatches: 0,
          truncated: false,
          tokensSaved: 0,
          tokenCount: 0,
          originalTokenCount: 0,
          compressionRatio: 0,
          duration,
          cacheHit: false,
        },
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }

  /**
   * Build search pattern from string
   */
  private buildPattern(
    pattern: string,
    opts: Required<SmartGrepOptions>
  ): RegExp {
    let regexPattern = pattern;

    // Escape regex special characters if not in regex mode
    if (!opts.regex) {
      regexPattern = pattern.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    }

    // Add word boundary if whole word mode
    if (opts.wholeWord) {
      regexPattern = `\\b${regexPattern}\\b`;
    }

    // Build flags
    const flags = opts.caseSensitive ? 'g' : 'gi';

    return new RegExp(regexPattern, flags);
  }

  /**
   * The regex the caller may have meant, or null when there is nothing to warn
   * about.
   *
   * Null in three cases, each of which would make a hint wrong rather than
   * merely unhelpful: the search is already a regex search; escaping changed
   * nothing, so literal and regex mean the same thing; or the pattern is not
   * valid regex syntax, so `regex: true` would not have helped either.
   *
   * NOT global. The caller tests whole file contents with it, and a `g` regex
   * carries `lastIndex` between calls -- reusing one across files would skip
   * matches and make the hint depend on file order.
   */
  private buildRegexProbe(
    pattern: string,
    opts: Required<SmartGrepOptions>
  ): RegExp | null {
    if (opts.regex) return null;

    const escaped = pattern.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    if (escaped === pattern) return null;

    // A LITERAL SEARCH MUST NOT BE ABLE TO HANG THE PROCESS.
    //
    // Compiling and running the caller's pattern is exposure this probe
    // introduces: before it, `(a+)+$` was plain text and cost nothing. Measured
    // against a 26-character line, the unguarded probe spent 10.5 SECONDS
    // backtracking. The hint is a convenience, so declining to offer it on a
    // pathological pattern costs the caller nothing they had before.
    if (hasNestedQuantifier(pattern)) return null;

    try {
      const body = opts.wholeWord ? `\\b${pattern}\\b` : pattern;
      return new RegExp(body, opts.caseSensitive ? '' : 'i');
    } catch {
      return null;
    }
  }

  /**
   * Check if a file is binary
   */
  private async isBinaryFile(filePath: string): Promise<boolean> {
    try {
      if (isBinaryType(filePath)) return true;
      return await hasBinaryPrefix(filePath);
    } catch {
      return false;
    }
  }

  /**
   * Get grep statistics
   */
  getStats(): {
    totalSearches: number;
    cacheHits: number;
    totalTokensSaved: number;
    averageReduction: number;
  } {
    const grepMetrics = this.metrics.getOperations(0, 'smart_grep');

    const totalSearches = grepMetrics.length;
    const cacheHits = grepMetrics.filter((m) => m.cacheHit).length;
    const totalTokensSaved = grepMetrics.reduce(
      (sum, m) => sum + (m.savedTokens || 0),
      0
    );
    const totalInputTokens = grepMetrics.reduce(
      (sum, m) => sum + (m.inputTokens || 0),
      0
    );
    const totalOriginalTokens = totalInputTokens + totalTokensSaved;

    const averageReduction =
      totalOriginalTokens > 0
        ? (totalTokensSaved / totalOriginalTokens) * 100
        : 0;

    return {
      totalSearches,
      cacheHits,
      totalTokensSaved,
      averageReduction,
    };
  }
}

/**
 * Get smart grep tool instance
 */
export function getSmartGrepTool(
  cache: CacheEngine,
  tokenCounter: TokenCounter,
  metrics: MetricsCollector
): SmartGrepTool {
  return new SmartGrepTool(cache, tokenCounter, metrics);
}

/**
 * CLI function - Creates resources and uses factory
 */
export async function runSmartGrep(
  pattern: string,
  options: SmartGrepOptions = {}
): Promise<SmartGrepResult> {
  const cache = new CacheEngine(
    resolveCacheLocation(join(homedir(), '.hypercontext', 'cache')),
    100
  );
  const tokenCounter = new TokenCounter();
  const metrics = new MetricsCollector();

  const tool = getSmartGrepTool(cache, tokenCounter, metrics);
  return tool.grep(pattern, options);
}

/**
 * MCP Tool Definition
 */
export const SMART_GREP_TOOL_DEFINITION = {
  name: 'smart_grep',
  description:
    'Search file contents. Hits come back grouped by file as [line, text] pairs. When a page cannot show every hit, `distinct` lists each distinct matched text once, as [text, occurrences, first file:line]; use it to answer "which X exist" instead of paging with offset.',
  annotations: {
    title: 'Search file contents efficiently',
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
  inputSchema: {
    type: 'object',
    properties: {
      pattern: {
        type: 'string',
        description: 'Search pattern (string or regex)',
      },
      path: {
        type: 'string',
        description:
          'Directory to search. Preferred over cwd; without it the search falls back to the server process directory rather than your project.',
      },
      cwd: {
        type: 'string',
        description: 'Working directory for search',
      },
      files: {
        type: 'array',
        items: { type: 'string' },
        description: 'File patterns to search (glob patterns)',
      },
      caseSensitive: {
        type: 'boolean',
        description: 'Case-sensitive search',
        default: false,
      },
      regex: {
        type: 'boolean',
        description: 'Treat pattern as regex',
        default: false,
      },
      extensions: {
        type: 'array',
        items: { type: 'string' },
        description: 'Search only these file extensions',
      },
      includeContext: {
        type: 'boolean',
        description: 'Include context lines around matches',
        default: false,
      },
      contextBefore: {
        type: 'number',
        description: 'Lines of context before match',
        default: 0,
      },
      contextAfter: {
        type: 'number',
        description: 'Lines of context after match',
        default: 0,
      },
      limit: {
        type: 'number',
        description: 'Maximum matches to return',
      },
      filesWithMatches: {
        type: 'boolean',
        description: 'Only return filenames, not matches',
        default: false,
      },
      count: {
        type: 'boolean',
        description: 'Only return match counts per file',
        default: false,
      },
      // DECLARED BECAUSE THEY ARE ACCEPTED. The server spreads the caller's whole
      // argument object into options, so each of these already worked -- it simply
      // could not be discovered, and a caller guessing a neighbouring name got
      // silence rather than an error.
      wholeWord: {
        type: 'boolean',
        description: 'Match whole words only',
        default: false,
      },
      excludeExtensions: {
        type: 'array',
        items: { type: 'string' },
        description: 'Skip files with these extensions',
        default: ['.min.js', '.map', '.lock'],
      },
      skipBinary: {
        type: 'boolean',
        description: 'Skip files that look binary',
        default: true,
      },
      deadlineMs: {
        type: 'number',
        description:
          'Wall-clock budget in ms for the whole search (default 10000). On expiry the search returns what it found with metadata.searchTruncated set, instead of running until the calling tool times out.',
      },
      ignore: {
        type: 'array',
        items: { type: 'string' },
        description:
          'Glob patterns to skip. Defaults exclude node_modules, .git, dist and build (and, outside a git checkout, common build output such as bin, obj and target); pass [] and includeIgnored: true to search everything.',
        default: [
          '**/node_modules/**',
          '**/.git/**',
          '**/dist/**',
          '**/build/**',
        ],
      },
      includeIgnored: {
        type: 'boolean',
        description:
          'Also search files .gitignore excludes, such as bin/ and obj/ build output (default false).',
        default: false,
      },
      includeColumn: {
        type: 'boolean',
        description: 'Include the 0-based column of each match',
        default: false,
      },
      maxMatchesPerFile: {
        type: 'number',
        description: 'Stop after this many matches in any one file',
      },
      offset: {
        type: 'number',
        description:
          'Skip this many matches before returning any; use with limit to page',
        default: 0,
      },
      useCache: {
        type: 'boolean',
        description:
          'Serve a previously cached result for the same query. Off by default: a cached search is keyed on the query, not on the tree it ran against, so a file created between two identical searches will not appear.',
        default: false,
      },
      ttl: {
        type: 'number',
        description: 'Cache lifetime in seconds, when useCache is on',
        default: 300,
      },
      maxFileSize: {
        type: 'number',
        description: 'Skip files larger than this many bytes',
        default: 10485760,
      },
      encoding: {
        type: 'string',
        description: 'File encoding used to read candidates',
        default: 'utf-8',
      },
    },
    required: ['pattern'],
  },
};
