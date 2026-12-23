// GENERATED FILE -- do not edit.
// Source of truth: src/hooks-core/policy.mjs. Regenerate with `npm run sync:hooks`.
/**
 * Shared policy for the token-optimizer Claude Code hooks.
 *
 * WHY THIS EXISTS: before this module, installing the plugin registered exactly
 * one hook -- a PreToolUse advisory on `Read` -- whose default action was a
 * non-blocking tip. An agent that ignored the tip (most of them, most of the
 * time) used zero optimized tooling, so a user could install the plugin, see it
 * listed in `/mcp`, and save nothing at all. The skill did not help: skills are
 * model-invoked, so it only loads if the model already decided it cared.
 *
 * The redesign inverted the default so that optimized tooling was the path of
 * least resistance: expensive built-in calls were DENIED with a message naming
 * the exact replacement to call. Most of this module exists to make that safe.
 *
 * REFUSALS ARE NOW OPT-IN, because measurement did not support them. Two
 * independent harnesses agree that enforcing is the worst posture we ship --
 * THOL: enforce costs 1.471x control per task (median) at score 0.960 and
 * 20.3 turns, against assist's 0.971 and 14.4 and control's 0.969 and 16.2;
 * ledger cold: enforce/advise 1.147
 * [1.065, 1.235] while advise/assist-mcp is 1.028 [0.951, 1.114]. So the cost is
 * the refusals themselves, not the routing advisory or retrieval, and the
 * machinery below is retained and exercised rather than deleted: `enforce`
 * remains one variable away for anyone who wants it. See `mode()`.
 *
 * FOUR SAFETY PROPERTIES, none of which are optional:
 *
 *   1. FAIL OPEN. Any unexpected condition -- bad payload, unreadable file,
 *      thrown exception -- allows the original call. A token optimizer that
 *      wedges the agent is worse than one that saves nothing.
 *
 *   2. LOOP BREAKING. A denial is only ever issued once per target. If the
 *      model comes back to the same file a second time, it is allowed through.
 *      This is what makes the design safe when the MCP server is missing or
 *      broken: the agent pays one wasted turn, then proceeds normally, with no
 *      human intervention and no permanent breakage.
 *
 *   3. AN ESCAPE HATCH THAT IS ONE VARIABLE. TOKEN_OPTIMIZER_MODE=off disables
 *      everything; =advise restores the old non-blocking behaviour; =enforce
 *      turns refusals back on now that they are no longer the default.
 *
 *   4. NO BLOCKING OF CHEAP CALLS. Small files, paged reads, and searches that
 *      already read from a pipe cost little and are left alone. Blocking them
 *      would trade real tokens for hook overhead and user irritation.
 */

import {
  statSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
  renameSync,
  openSync,
  closeSync,
  unlinkSync,
  writeSync,
} from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createHash } from 'node:crypto';
import { isFsSafePath } from './paths.mjs';
// The advisory's own per-session cap, imported rather than duplicated so the
// merge below cannot drift from the producer that applies it.
import { SESSION_CAP as ADVISED_CAP } from './advise.mjs';
import { noteHookOutput } from './observability.mjs';
import { repoAskEnabled } from './quiet-env.mjs';
import { RECLASSIFY_WINDOW, TaskCategory, mayReplace } from './task-class.mjs';

/** Enforcement modes, least to most permissive. */
export const MODE_ENFORCE = 'enforce';
export const MODE_ADVISE = 'advise';
/**
 * Refusals off, everything else on.
 *
 * THE POSTURE THAT WAS MISSING. `off` is not "enforcement disabled" -- it exits
 * the hook process (see adapter.mjs and stop-harvest.mjs), taking retrieval,
 * injection and harvest with it. The experiment arms cannot express this either:
 * they are cumulative, and every arm carrying retrieval also carries routing.
 *
 * So there was no way to run the knowledge graph without also refusing tool
 * calls -- which is exactly the configuration a benchmark needed, since the
 * enforcing default measured 1.687x vanilla Claude Code while `off` measured
 * 0.904 with most of the product switched off.
 *
 * Quieter than `advise`: no refusal AND no routing advisory, because an
 * advisory still spends context on every matched call.
 */
export const MODE_ASSIST = 'assist';
export const MODE_OFF = 'off';

/**
 * Whether this posture may refuse a tool call.
 *
 * A PREDICATE RATHER THAN A THIRD `!==` COMPARISON. Two call sites in
 * adapter.mjs previously excluded only `advise` -- one gating whether a refusal
 * is emitted, one choosing between "a built-in call is denied" and "these are
 * recommendations" in the session-start guidance. Adding a mode without
 * updating both would have left assist telling the model its calls would be
 * denied while allowing every one of them, and the next mode would have to
 * find all the sites again.
 */
export function refusalsEnabled() {
  return mode() === MODE_ENFORCE;
}

/**
 * Reads the mode. ASSIST IS THE DEFAULT, on measurement.
 *
 * This said "Enforcement is the DEFAULT -- that is the entire point of the
 * redesign". The redesign's point was to make the product pay for itself, and
 * enforcement was the assumed way there rather than a measured one. Two
 * independent harnesses now say it is the worst posture we ship:
 *
 *   THOL 2.1.251, 17 tasks x 3 reps x 3 arms as designed -- 51 runs per arm,
 *   but 49 for enforce: `web-research-oss-inventory` retained 1 of its 3
 *   enforce repetitions. That shortfall is not incidental, and the paragraph
 *   below is about what it does to a summed total.
 *     control  score 0.969  turns 16.2
 *     assist   score 0.971  turns 14.4   <- better on both
 *     enforce  score 0.960  turns 20.3   <- worse on both
 *
 *     per-task median cost, enforce/control: 1.471 (mean 1.656)
 *     enforce is cheaper on 2 of 17 tasks
 *
 *   READ THE PER-TASK RATIO, NOT THE RUN TOTALS. Summed over the campaign
 *   enforce spent $18.96 against control's $21.13, which inverts the
 *   conclusion -- and it is an artefact: `web-research-oss-inventory` costs
 *   $3.46 a run and kept only 1 of 3 enforce reps, so the arm with fewer
 *   runs of the most expensive task looks cheaper in a sum. The paired
 *   per-task comparison is the one that answers the question.
 *
 *   These figures replace an earlier set ($23.33/0.935, "losing 12 of 17")
 *   measured on a manifest that did not apply the enforce configuration.
 *   The direction was right and the magnitude was not: the cost penalty is
 *   larger than published, not smaller.
 *   Ledger cold track
 *     enforce/advise    1.147 [1.065, 1.235]  refusals cost 14.7%
 *     advise/assist-mcp 1.028 [0.951, 1.114]  the advisory itself is free
 *
 * So the refusals are the whole cost: not the routing advisory, not retrieval.
 * Enforce's worst tasks are the small cheap ones, where one refused turn is a
 * large fraction of the total (code-bugfix-py 2.196, code-comprehension-django
 * 2.316, code-settings-inventory-django 3.274). The mechanism is visible in
 * the turn count: 20.3 against control's 16.2, because a refusal spends a turn
 * before the work resumes.
 *
 * THE TYPO PROPERTY IS PRESERVED, which is what the old comment was really
 * protecting. An unrecognised value still falls back to a posture with routing,
 * retrieval, capture and harvest all ON -- `off` is the only value that exits
 * the hook process, and it remains reachable only by asking for it exactly. A
 * typo cannot quietly turn the product off; it can now only decline to refuse.
 */
export function mode() {
  const raw = (process.env.TOKEN_OPTIMIZER_MODE || '').trim().toLowerCase();
  if (raw === MODE_OFF) return MODE_OFF;
  if (raw === MODE_ADVISE) return MODE_ADVISE;
  if (raw === MODE_ENFORCE) return MODE_ENFORCE;
  return MODE_ASSIST;
}

function intEnv(name, fallback) {
  const parsed = Number(process.env[name]);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

/**
 * Size at which a built-in read stops being cheap.
 *
 * 25 KB is roughly 6-8k tokens -- several percent of a context window for a
 * single file. Below it the hook's own overhead is a meaningful fraction of the
 * savings, so the call is left alone.
 */
export const largeFileBytes = () =>
  intEnv('TOKEN_OPTIMIZER_LARGE_READ_BYTES', 25_600);

/**
 * Size below which NO refusal can pay for itself.
 *
 * A refusal is not free: the message replacing the file is itself 50-110 tokens
 * of context. Refusing a file smaller than that spends more than it saves, and
 * a negative saving is the one number this project must never produce.
 *
 * Measured live: a re-read of a 9-byte `version.json` -- 2 tokens of content --
 * was refused with a 57-token message, 28x worse than allowing the read. The
 * re-read branch had reasoned that "the saving is proportional to the whole file
 * regardless of how small it is", which is true of the SAVING and silently
 * assumes the refusal costs nothing.
 *
 * 1 KB is about 256 tokens, comfortably above the largest refusal this hook
 * emits, so a refusal above the floor always pays.
 */
export const refusalFloorBytes = () =>
  intEnv('TOKEN_OPTIMIZER_REFUSAL_FLOOR_BYTES', 1_024);

/** Extensions whose bytes are not tokens, so byte thresholds do not apply. */
const BINARY_EXTENSIONS = new Set([
  '.png',
  '.jpg',
  '.jpeg',
  '.gif',
  '.webp',
  '.bmp',
  '.ico',
  '.svg',
  '.pdf',
  '.zip',
  '.gz',
  '.tar',
  '.7z',
  '.rar',
  '.exe',
  '.dll',
  '.so',
  '.dylib',
  '.bin',
  '.wasm',
  '.mp3',
  '.mp4',
  '.wav',
  '.mov',
  '.woff',
  '.woff2',
  '.ttf',
  '.eot',
]);

export function isBinaryPath(path) {
  const dot = path.lastIndexOf('.');
  return dot !== -1 && BINARY_EXTENSIONS.has(path.slice(dot).toLowerCase());
}

/**
 * Directories owned by a machine rather than by a person.
 *
 * Found live: a `Read` of `.git/index` -- 1.3 MB of binary index -- was REFUSED
 * with an offer of "structure and what is known about it", delivered an empty
 * structure section because there is none, and pointed at smart_read, which
 * would have dumped the binary. The same call also wrote `.git/index` into the
 * knowledge graph as a file node.
 *
 * Extension-based binary detection cannot catch this: `.git/index` has no
 * extension. These paths are excluded wholesale instead -- nothing here is
 * knowledge, all of it churns constantly (so it would thrash staleness), and
 * none of it is something a person reads.
 */
const MACHINE_OWNED =
  /(?:^|[/\\])(?:\.git|\.hg|\.svn|node_modules|\.venv|__pycache__|\.next|\.turbo|dist|obj|bin)(?:[/\\]|$)/i;

/**
 * Collapses `.` and `..` textually, without touching the filesystem.
 *
 * `node_modules/../src/large.ts` is an AUTHORED file, but the raw string
 * contains `node_modules/`, so matching before normalising excluded it from
 * harvesting and let that spelling slip past Read enforcement. Resolving the
 * segments first means classification depends on where a path POINTS, not on
 * how it happens to be written.
 *
 * Textual, deliberately: these paths are frequently relative, and resolving
 * against cwd would answer a different question -- and would answer it
 * differently in the hook process than in the caller.
 */
function normalizeSegments(p) {
  const drive = /^[a-z]:/i.test(p) ? p.slice(0, 2) : '';
  const rest = drive ? p.slice(2) : p;
  const rooted = rest.startsWith('/');

  const out = [];
  for (const seg of rest.split('/')) {
    if (!seg || seg === '.') continue;
    if (seg === '..') {
      // Above the root is still the root; above a relative start is a real
      // `..` that must be kept, or the path would silently change meaning.
      if (out.length && out[out.length - 1] !== '..') out.pop();
      else if (!rooted && !drive) out.push('..');
      continue;
    }
    out.push(seg);
  }

  return drive + (rooted || drive ? '/' : '') + out.join('/');
}

/** Whether a path lives inside -- or IS -- something the user never authored. */
export function isMachineOwned(path) {
  // The trailing `$` in MACHINE_OWNED matters: a git worktree or submodule
  // stores `.git` as a FILE, so `/repo/.git` has no trailing separator and
  // was classified as authored content -- putting git metadata through Read
  // refusal and into the knowledge graph.
  return MACHINE_OWNED.test(
    normalizeSegments(
      String(path || '')
        .split('\\')
        .join('/')
    )
  );
}

/** Size in bytes, or -1 when the path is missing or is not a regular file. */
export function fileSize(path) {
  // A path carrying U+10FFFF aborts libuv instead of throwing, so the catch
  // below cannot help. Checked here rather than at each call site: this is
  // exported and widely used, and review already found one caller that stat-ed
  // an unguarded path ahead of a call-site check.
  if (!isFsSafePath(path)) return -1;
  try {
    const st = statSync(path);
    return st.isFile() ? st.size : -1;
  } catch {
    return -1;
  }
}

/* ------------------------------------------------------------------ *
 * Session state
 *
 * Re-reads are the single biggest miss in the previous design, which gated
 * purely on file SIZE. A 5 KB config read twenty times across a session costs
 * far more than one 200 KB file read once, and the old hook never fired on it.
 * Catching that requires remembering what this session already read, which
 * means state on disk, keyed by the session id the hook payload carries.
 * ------------------------------------------------------------------ */

/**
 * Where per-session hook state lives.
 *
 * Read per call rather than captured at import, so a test can point it at a
 * temp directory. Contention on this file is the normal case -- parallel tool
 * calls each spawn their own hook process -- and it was untestable while the
 * path was a module constant, which is part of why an unlocked
 * read-modify-write survived here unnoticed.
 */
const stateRoot = () =>
  process.env.TOKEN_OPTIMIZER_STATE_DIR ||
  join(tmpdir(), 'token-optimizer-hooks');

/**
 * Per SESSION and per AGENT, not per session alone.
 *
 * Every subagent inherits its parent's session id, so keying on the session
 * alone gave all of them ONE `seen` set. An agent was then refused a file it had
 * never opened -- observed verbatim: "release.yml is UNCHANGED since you last
 * read it this session" -- because a different agent had read it. That agent
 * fell back to Bash to get the contents, which defeats the optimizer and costs
 * more than the read it replaced.
 *
 * `agent` is the caller's transcript path, which is distinct per subagent. It is
 * HASHED rather than sanitised into the filename: it is an absolute path, so
 * stripping separators would collide across directories, and the digest keeps
 * the name bounded.
 *
 * Absent, the scope falls back to the session -- the main session's own calls
 * must keep sharing one state, or the once-per-session gates would reset on
 * every tool call.
 */
/**
 * What `toolCalls` held when a snapshot was handed out, per snapshot.
 *
 * WHY A COUNT NEEDS THIS AND A TALLY DOES NOT. Every other count here merges by
 * `Math.max`, which is right when being low costs a late reminder. This one
 * prices an outline: two hooks that each load a session at n, each count their
 * own call, and each save n+1 leave it at n+1, so a call is forgotten and the
 * next hook prices from a stale position.
 *
 * Knowing what the snapshot STARTED at turns the save into "add what this
 * caller counted" instead of "keep the larger number", so concurrent callers
 * sum. A WeakMap keyed on the snapshot, because the unit that counts is one
 * loaded state: a module-level number would make two snapshots in one process
 * share a claim, and a field on the state would be a field that does not
 * survive a reload -- which is the one thing session state may not have
 * (tests/hooks/state-fields-survive-reload.test.mjs).
 *
 * Nothing is persisted and nothing is held: an entry dies with its snapshot.
 */
const loadedCalls = new WeakMap();

function statePath(sessionId, agent) {
  // Session ids come from the harness and are uuid-shaped, but they land in a
  // file path, so anything that could traverse is stripped rather than trusted.
  const safe = String(sessionId || 'default').replace(/[^A-Za-z0-9_-]/g, '');
  const scope = agent
    ? `-${createHash('sha256').update(String(agent)).digest('hex').slice(0, 12)}`
    : '';
  return join(stateRoot(), `${safe || 'default'}${scope}.json`);
}

/** A usable state object, whatever was on disk. */
function emptyState() {
  return {
    seen: {},
    denied: {},
    injected: [],
    actCounts: {},
    forecast: null,
    edits: 0,
    verifiedEdits: 0,
    verificationContinued: false,
    backlogContinuations: 0,
    nightlySweepContinued: false,
    editedFiles: [],
    harvestedEdits: 0,
    recordingNudged: false,
    // The recording guidance has been delivered (#357, M5); see
    // recordingGuidance in adapter.mjs.
    recordingGuided: false,
    // ...and the injection holdout actually served it, so the model was asked.
    // recordingGuided alone is also set when the holdout withheld it.
    recordingGuidanceServed: false,
    // The session was told it is above its compaction window (context-window.mjs).
    overWindowNoted: false,
    // Facts the search advisory has already delivered this session. Without
    // this in the default, loadState returned an object with no `advised`, the
    // router rebuilt an empty Set on every hook process, and the same advisory
    // was re-emitted for every search -- the one behaviour its own comment
    // says is worse than staying silent, because a block the model has learned
    // to skip costs tokens and buys nothing.
    advised: [],
    routingAdvised: [],
    subagentBriefed: false,
    // Consecutive single, unbatched shell commands, and whether the batching
    // nudge has been given (see batchingNudge).
    singleRun: 0,
    batchNudged: false,
    seenUrls: {},
    toolCalls: 0,
    optimizerToolAbsentAt: {},
    optimizerToolOkAt: {},
    // When the host last reported the optimizer server failed to connect; a
    // reconnect revokes only the absences that failure caused.
    optimizerServerFailedAt: 0,
    optimizerTools: [],
    optimizerToolsObservedAt: 0,
    taskClass: null,
    // When the prompt hook last said the output-discipline block, and when the
    // context was last rebuilt (SessionStart: startup, resume, clear, compact).
    // The block is said again once the context it was said into is gone.
    disciplineServedAt: 0,
    disciplineReleasedAt: 0,
    contextStartedAt: 0,
    // What was in view when the context was last compacted: clearSeen empties
    // `seen` for the read cache, and SessionStart's restoration still needs it.
    compactionAnchors: null,
    // The harvest nudge the Stop hook held for the next turn (null when none).
    pendingHarvest: null,
    // The last user prompt classified from a client that reports the prompt on
    // every model invocation rather than once (Antigravity's PreInvocation
    // lastUserInput): a digest, so the same prompt is classified once.
    promptKey: null,
    repeats: {},
  };
}

/**
 * Loads session state, validating its SHAPE and not merely that it parsed.
 *
 * Only a parse *throw* used to fall back to a default, so a file containing
 * `null`, `{}`, or a layout from an older version produced an object with no
 * `seen`/`denied` maps -- and the very next property access threw inside the
 * router. That exception is caught and fails open, so the visible symptom would
 * have been "enforcement silently stops working for this session", which is
 * exactly the kind of quiet failure that never gets reported.
 */
/** Remembers a snapshot's starting count and returns it. */
/**
 * The harvest nudge each snapshot was loaded with, for the same reason as
 * loadedCalls: saveState must tell "this caller set or cleared it" from "this
 * caller merely loaded it", or a hook process that loaded before Stop wrote the
 * nudge would erase it on its own save.
 */
const loadedHarvest = new WeakMap();

/** The task class each loaded snapshot started from; see mergedTaskClass. */
const loadedTaskClass = new WeakMap();

function tracked(state) {
  loadedCalls.set(state, Number(state.toolCalls) || 0);
  loadedTaskClass.set(state, validTaskClass(state.taskClass));
  loadedHarvest.set(state, state.pendingHarvest ?? null);
  return state;
}

/** Did this caller change the nudge it loaded (or is the state hand-built)? */
function changedHarvest(state) {
  if (!loadedHarvest.has(state)) return Object.prototype.hasOwnProperty.call(state, 'pendingHarvest');
  return (state.pendingHarvest ?? null) !== loadedHarvest.get(state);
}

/** A stored task category, or null when absent or malformed. */
const MAX_COMPACTION_ANCHORS = 64;

/** `{paths, at}` as clearSeen writes it -- `paths` may be empty -- or null. */
function validAnchors(value) {
  if (!value || typeof value !== 'object' || !Array.isArray(value.paths)) return null;
  if (!Number.isFinite(value.at) || value.at <= 0) return null;
  const paths = value.paths.filter((p) => typeof p === 'string').slice(-MAX_COMPACTION_ANCHORS);
  return { paths, at: value.at };
}

function validTaskClass(value) {
  if (!value || typeof value !== 'object' || typeof value.category !== 'string') return null;
  return {
    category: value.category,
    source: typeof value.source === 'string' ? value.source : 'none',
    calls: Number.isFinite(value.calls) && value.calls > 0 ? value.calls : 0,
    gen: Number.isFinite(value.gen) && value.gen > 0 ? value.gen : 0,
  };
}

/**
 * The task class after one caller's save, under the lock.
 *
 * GENERATIONS FIRST. Each prompt starts one (task-session.mjs). A save from an
 * older generation -- a post-tool hook that loaded before the next prompt
 * landed -- loses outright, so a late correction for the previous task cannot
 * become the new task's category.
 *
 * WITHIN A GENERATION, COUNTS ARE ADDED, NOT MAXED, as toolCalls is: six
 * parallel hooks that each loaded calls=0 and saved calls=1 counted six calls,
 * not one. The category is this caller's only if this caller moved it;
 * otherwise whatever is stored stands, so a mere tally never undoes a
 * concurrent correction. A snapshot this module never handed out (a hand-built
 * state) has nothing to add to and simply carries its own values.
 *
 * A CORRECTION OBEYS THE RULES A SINGLE CALL DOES, judged against what is
 * stored rather than what the caller loaded. It must replace the stored
 * category by the overrule rule (mayReplace), so a parallel `fix` cannot undo a
 * stored `rewrite`. And the call behind it must fall inside the window once the
 * calls other hooks saved meanwhile are counted -- a hook that loaded calls=5
 * cannot know it was the seventh. Its position is assigned here, under the
 * lock: its last counted call follows every count already stored; a result
 * judged without counting belongs to the call its loaded count ends on.
 */
function mergedTaskClass(current, mine, loaded) {
  const a = validTaskClass(current);
  const b = validTaskClass(mine);
  if (!b) return a;
  if (!a || b.gen > a.gen) return b;
  if (b.gen < a.gen) return a;
  // `loaded` is undefined for an untracked (hand-built) state, and null for a
  // loaded state that had no task class yet -- a client with no prompt hook,
  // whose first tool calls start from the UNKNOWN row with nothing counted.
  const base =
    loaded === undefined
      ? null
      : (validTaskClass(loaded) ?? { category: TaskCategory.UNKNOWN, source: 'none', calls: 0, gen: 0 });
  const sameGen = base !== null && base.gen === b.gen;
  const added = sameGen ? Math.max(0, b.calls - base.calls) : 0;
  const moved = !sameGen || b.category !== base.category;
  const calls = Math.max(a.calls + added, b.calls);
  if (!moved) return { ...a, calls };
  const position = added > 0 ? a.calls + added : base ? base.calls : b.calls;
  const admitted = position <= RECLASSIFY_WINDOW && mayReplace(a.category, b.category);
  return { ...(admitted ? b : a), calls };
}

export function loadState(sessionId, agent) {
  try {
    const parsed = JSON.parse(
      readFileSync(statePath(sessionId, agent), 'utf8')
    );
    if (!parsed || typeof parsed !== 'object') return tracked(emptyState());
    return tracked({
      seen: parsed.seen && typeof parsed.seen === 'object' ? parsed.seen : {},
      denied:
        parsed.denied && typeof parsed.denied === 'object' ? parsed.denied : {},
      // WITHOUT THIS THE ONCE-PER-SESSION GATE DOES NOT EXIST. Every tool call
      // is a separate hook PROCESS, so a set held only in memory dies with the
      // process that built it: the router recorded which findings it had
      // injected, saveState dropped the field, and the next call re-injected
      // the same advice. The gate looked correct in unit tests, which share one
      // process, and did nothing at all in production.
      injected: Array.isArray(parsed.injected) ? parsed.injected : [],
      // THE SAME REASON, ONE FIELD LATER. Every tool call is a separate process,
      // so a per-session tally not carried through here resets on every call and
      // can never reach a threshold. The act counter was written by the router and
      // dropped on the next load, so "three verification steps this session"
      // counted to one forever -- invisible rather than broken, which is the
      // harder failure to notice.
      actCounts:
        parsed.actCounts &&
        typeof parsed.actCounts === 'object' &&
        !Array.isArray(parsed.actCounts)
          ? parsed.actCounts
          : {},
      // THE SAME REASON A THIRD TIME. The forecast throttle records when the panel was last
      // computed and what runway it last SHOWED, and both are meaningless within a single hook
      // process -- every tool call is a new one. Dropped here, `checkedAt` would reset on every
      // call and the panel would rebuild itself, transcript parse and all, on each tool use; and
      // `shown` would reset, so worthSurfacing would compare against nothing and re-interrupt with
      // the same runway forever.
      // AND ITS TIMESTAMP MUST BE A NUMBER. The shape check alone accepted `checkedAt: "1700"`,
      // and both the throttle comparison and the merge below order by it -- so a persisted numeric
      // STRING compares by lexicographic coercion and can beat a later real timestamp, freezing
      // the throttle open or shut. Same class as every other field validated here: a value that
      // parsed is not a value that means anything.
      forecast:
        parsed.forecast &&
        typeof parsed.forecast === 'object' &&
        !Array.isArray(parsed.forecast) &&
        Number.isFinite(parsed.forecast.checkedAt)
          ? parsed.forecast
          : null,
      // THE SAME REASON AS EVERY FIELD ABOVE. Every tool call is a separate hook process, so a
      // counter not carried through here resets to zero on each one and can never reach a
      // threshold -- which is exactly how the act counter came to sit at one forever.
      edits: Number.isFinite(parsed.edits) ? parsed.edits : 0,
      verifiedEdits: Number.isFinite(parsed.verifiedEdits) && parsed.verifiedEdits >= 0 ? parsed.verifiedEdits : 0,
      verificationContinued: parsed.verificationContinued === true,
      backlogContinuations: Number.isFinite(parsed.backlogContinuations) && parsed.backlogContinuations >= 0 ? parsed.backlogContinuations : 0,
      nightlySweepContinued: parsed.nightlySweepContinued === true,
      editedFiles: Array.isArray(parsed.editedFiles) ? parsed.editedFiles : [],
      // Stop hooks run in a fresh process. Remember how many confirmed edits
      // the active model has already been asked to harvest so a client that
      // clears stop_hook_active after continuation cannot restart the loop.
      harvestedEdits: Number.isFinite(parsed.harvestedEdits)
        ? parsed.harvestedEdits
        : 0,
      recordingNudged: parsed.recordingNudged === true,
      recordingGuided: parsed.recordingGuided === true,
      recordingGuidanceServed: parsed.recordingGuidanceServed === true,
      overWindowNoted: parsed.overWindowNoted === true,
      // Every hook call is a new process, so a field left out of this list is
      // forgotten between calls: that is how "said once" kept being said on
      // every search, and how a repeated WebFetch was never recognised
      // (issue #473). tests/hooks/state-fields-survive-reload.test.mjs fails
      // when a written field is missing here or from saveState's merge.
      routingAdvised: Array.isArray(parsed.routingAdvised)
        ? parsed.routingAdvised.filter((kind) => typeof kind === 'string').slice(-200)
        : [],
      subagentBriefed: parsed.subagentBriefed === true,
      singleRun: Number.isFinite(parsed.singleRun) && parsed.singleRun > 0 ? parsed.singleRun : 0,
      batchNudged: parsed.batchNudged === true,
      toolCalls: Number.isFinite(parsed.toolCalls) && parsed.toolCalls > 0 ? parsed.toolCalls : 0,
      seenUrls:
        parsed.seenUrls && typeof parsed.seenUrls === 'object' && !Array.isArray(parsed.seenUrls)
          ? parsed.seenUrls
          : {},
      // See loadedHarvest: saveState keeps a newer stored nudge unless this
      // caller changed what it loaded.
      pendingHarvest:
        typeof parsed.pendingHarvest === 'string' ? parsed.pendingHarvest : null,
      promptKey: typeof parsed.promptKey === 'string' ? parsed.promptKey : null,
      repeats:
        parsed.repeats && typeof parsed.repeats === 'object' ? parsed.repeats : {},
      // Written through stampTool (capabilities.mjs) and merged by saveState,
      // but never read back, so #469's availability timestamps were lost on
      // every reload.
      optimizerToolAbsentAt:
        parsed.optimizerToolAbsentAt &&
        typeof parsed.optimizerToolAbsentAt === 'object' &&
        !Array.isArray(parsed.optimizerToolAbsentAt)
          ? parsed.optimizerToolAbsentAt
          : {},
      optimizerToolOkAt:
        parsed.optimizerToolOkAt &&
        typeof parsed.optimizerToolOkAt === 'object' &&
        !Array.isArray(parsed.optimizerToolOkAt)
          ? parsed.optimizerToolOkAt
          : {},
      optimizerServerFailedAt:
        Number.isFinite(parsed.optimizerServerFailedAt) && parsed.optimizerServerFailedAt > 0
          ? parsed.optimizerServerFailedAt
          : 0,
      advised: Array.isArray(parsed.advised)
        ? parsed.advised.filter((f) => typeof f === 'string')
        : [],
      // Runtime MCP registration is session evidence, not an install-time
      // assumption. Keep the exact inventory from SessionStart so later hook
      // processes can avoid redirecting to schemas the host did not expose.
      optimizerTools: Array.isArray(parsed.optimizerTools)
        ? parsed.optimizerTools.filter((name) => typeof name === 'string')
        : [],
      optimizerToolsObservedAt: Number.isFinite(parsed.optimizerToolsObservedAt)
        ? parsed.optimizerToolsObservedAt
        : 0,
      // The task category (task-class.mjs). Set at prompt submit, corrected by
      // the first tool calls, and read by every hook that applies a setting.
      taskClass: validTaskClass(parsed.taskClass),
      disciplineServedAt: Number.isFinite(parsed.disciplineServedAt) ? parsed.disciplineServedAt : 0,
      disciplineReleasedAt: Number.isFinite(parsed.disciplineReleasedAt) ? parsed.disciplineReleasedAt : 0,
      contextStartedAt: Number.isFinite(parsed.contextStartedAt) ? parsed.contextStartedAt : 0,
      compactionAnchors: validAnchors(parsed.compactionAnchors),
    });
  } catch {
    return tracked(emptyState());
  }
}

/**
 * Persists session state, merging rather than overwriting.
 *
 * CONCURRENCY IS THE NORMAL CASE HERE, not an edge case: a client may run
 * several tool calls in parallel, and each one spawns its own hook process.
 * Those processes load, mutate and save the same file with no lock between
 * them, so a plain write means the last writer erases whatever the others
 * recorded -- losing a `denied` entry re-arms a refusal that was already
 * issued, which is precisely the loop the design promises cannot happen.
 *
 * Re-reading and merging immediately before writing shrinks that window to the
 * gap between read and rename. It does not close it -- that needs a lock file,
 * which is a poor trade for state whose worst-case loss is one extra refusal --
 * but it turns "last writer wins" into "union of writers", which is the
 * behaviour the two maps actually want, since both are append-only sets.
 */
/** How many calls this snapshot counted since it was loaded. */
function countedBy(state) {
  if (!loadedCalls.has(state)) return 0;
  return Math.max(0, (Number(state.toolCalls) || 0) - loadedCalls.get(state));
}

export function saveState(sessionId, state, agent) {
  let lock = null;
  try {
    mkdirSync(stateRoot(), { recursive: true, mode: 0o700 });

    // A LOCK, because merging alone still loses updates: two processes can both
    // read, both merge, and the second write still discards the first's
    // additions. `wx` fails if the file exists, which makes creation an atomic
    // test-and-set on every platform we target.
    //
    // NO UNLOCKED READ-MODIFY-WRITE. This used to fall through and write anyway
    // when the lock could not be taken, which reintroduces exactly the lost
    // update the lock exists to prevent: a process that misses the lock reads
    // the pre-merge state and can erase an `injected` id another process just
    // recorded, letting the same finding be injected twice in one session.
    //
    // Skipping the write is the safe direction. The cost is that THIS process's
    // additions are not persisted, and every consequence of that is already
    // bounded by design -- a repeated denial is allowed through by rule, and a
    // repeated injection costs its tokens once more. A stale lock is still
    // broken and taken below, so a killed process cannot wedge enforcement.
    lock = takeLock(sessionId, agent);
    if (!lock) return false;

    const current = loadState(sessionId, agent);
    const merged = {
      seen: { ...current.seen, ...state.seen },
      denied: { ...current.denied, ...state.denied },
      // UNION, not overwrite. Two hook processes running in parallel each hold
      // their own view of what has been injected; taking the last writer's copy
      // would resurrect a finding the other had already delivered, which is the
      // repetition the once-per-session gate exists to stop.
      injected: [
        ...new Set([...(current.injected || []), ...(state.injected || [])]),
      ],
      // HIGHEST WINS, for the same concurrency reason and with the same
      // direction of safety. Two hook processes each read the tally, each
      // increment, and a last-writer merge would lose one -- so a session that
      // genuinely performed three acts of a class could sit at two forever and
      // the reminder would never fire. Taking the max keeps the count
      // monotonic: it can under-count under heavy parallelism, never over-count,
      // and an under-count costs a reminder rather than producing a false one.
      actCounts: (() => {
        const out = { ...(current.actCounts || {}) };
        for (const [k, v] of Object.entries(state.actCounts || {})) {
          out[k] = Math.max(Number(out[k]) || 0, Number(v) || 0);
        }
        return out;
      })(),
      // PER-KEY MAX, for the same concurrency reason as actCounts (#469). These
      // two maps record, per optimizer MCP tool, when a call last proved it
      // absent from the host's registry and when one last succeeded; whichever
      // instant is later decides whether the tool is offered. A field dropped
      // from this merge is a field that does not persist at all, which is what
      // this merge shape makes easy to miss -- the absence mark was invisible
      // in the state file until it was added here.
      optimizerToolAbsentAt: (() => {
        const out = { ...(current.optimizerToolAbsentAt || {}) };
        for (const [k, v] of Object.entries(state.optimizerToolAbsentAt || {})) {
          out[k] = Math.max(Number(out[k]) || 0, Number(v) || 0);
        }
        return out;
      })(),
      optimizerToolOkAt: (() => {
        const out = { ...(current.optimizerToolOkAt || {}) };
        for (const [k, v] of Object.entries(state.optimizerToolOkAt || {})) {
          out[k] = Math.max(Number(out[k]) || 0, Number(v) || 0);
        }
        return out;
      })(),
      // LATEST CHECK WINS, which is the opposite direction from the fields above and correct for
      // this one. `seen`, `denied`, `injected` and `actCounts` are all append-only, so a union or
      // a max is the safe merge. The forecast throttle is a POINT IN TIME: taking the older of two
      // concurrent checks would re-open the window and let the panel be rebuilt immediately, which
      // is the cost the throttle exists to bound.
      // HIGHEST WINS for the edit count, for the same concurrency reason as actCounts: two hook
      // processes each read, each increment, and last-writer would lose one. Monotonic beats
      // exact here -- undercounting delays a nudge, overcounting invents one.
      edits: Math.max(Number(current.edits) || 0, Number(state.edits) || 0),
      verifiedEdits: Math.max(0, Number(current.verifiedEdits) || 0, Number(state.verifiedEdits) || 0),
      verificationContinued: Boolean(current.verificationContinued || state.verificationContinued),
      backlogContinuations: Math.max(0, Number(current.backlogContinuations) || 0, Number(state.backlogContinuations) || 0),
      nightlySweepContinued: Boolean(current.nightlySweepContinued || state.nightlySweepContinued),
      optimizerServerFailedAt: Math.max(
        Number(current.optimizerServerFailedAt) || 0,
        Number(state.optimizerServerFailedAt) || 0
      ),
      editedFiles: [
        ...new Set([
          ...(state.editedFiles || []),
          ...(current.editedFiles || []),
        ]),
      ].slice(0, 20),
      // A later confirmed mutation increments edits beyond this watermark and
      // legitimately arms one new harvest. A boolean could never do that.
      harvestedEdits: Math.max(
        Number(current.harvestedEdits) || 0,
        Number(state.harvestedEdits) || 0
      ),
      // ONCE SET, STAYS SET. A nudge that can un-fire is a nudge that repeats.
      recordingNudged: Boolean(
        current.recordingNudged || state.recordingNudged
      ),
      // Same rule: guidance said once stays said.
      recordingGuided: Boolean(
        current.recordingGuided || state.recordingGuided
      ),
      recordingGuidanceServed: Boolean(
        current.recordingGuidanceServed || state.recordingGuidanceServed
      ),
      overWindowNoted: Boolean(
        current.overWindowNoted || state.overWindowNoted
      ),
      // UNION, AND CAPPED. Two hook processes can each deliver an advisory
      // before either writes, so last-writer-wins would forget one and repeat
      // it. A fact once told stays told -- that is the whole point of the set
      // -- so the merge is a union, bounded by the same SESSION_CAP the router
      // applies so a long session cannot grow this without limit.
      // BOUNDED OVERSHOOT UNDER CONCURRENCY, ACCEPTED DELIBERATELY. Two hook
      // processes can each read a set of size CAP-1, each emit an advisory,
      // and only then reach this merge -- so slightly more advice can reach
      // the model than the cap nominally allows. Preventing that requires
      // claiming capacity BEFORE emitting, which means taking the state lock
      // on every Grep and Glob in the PreToolUse hot path.
      //
      // Not worth it. The overshoot is bounded by the number of concurrent
      // hook processes, each advisory is under 200 bytes, and the persisted
      // set is still truncated here so nothing grows without limit. Paying a
      // lock acquisition on every search to save a few hundred bytes in a
      // rare race would cost more than the race does -- this is a budget
      // heuristic, not a correctness invariant.
      advised: [
        ...new Set([...(current.advised || []), ...(state.advised || [])]),
      ].slice(0, ADVISED_CAP),
      // Once-records, so a UNION: a sibling process that also advised must not
      // un-advise this one. Leaving them out of this merge forgot them on every
      // save, exactly as leaving them out of loadState did (issue #473).
      routingAdvised: [
        ...new Set([...(current.routingAdvised || []), ...(state.routingAdvised || [])]),
      ].slice(-200),
      subagentBriefed: Boolean(current.subagentBriefed || state.subagentBriefed),
      // The caller's own view of the run: it just observed this call.
      singleRun: Number(state.singleRun) || 0,
      batchNudged: Boolean(current.batchNudged || state.batchNudged),
      // NEWEST WINS. A prompt-submit classification and a tool-call correction
      // can race; the later decision is the one that saw more evidence.
      taskClass: mergedTaskClass(current.taskClass, state.taskClass, loadedTaskClass.get(state)),
      // POINTS IN TIME, so the latest wins. A boolean could never be reset by a
      // compaction: this merge would OR the old "said" back in.
      disciplineServedAt: Math.max(Number(current.disciplineServedAt) || 0, Number(state.disciplineServedAt) || 0),
      disciplineReleasedAt: Math.max(Number(current.disciplineReleasedAt) || 0, Number(state.disciplineReleasedAt) || 0),
      contextStartedAt: Math.max(Number(current.contextStartedAt) || 0, Number(state.contextStartedAt) || 0),
      // The latest compaction's set; a caller that loaded an older one keeps nothing back.
      compactionAnchors: [validAnchors(current.compactionAnchors), validAnchors(state.compactionAnchors)]
        .filter(Boolean)
        .sort((x, y) => y.at - x.at)[0] ?? null,
      // ADDED, NOT MAXED: what this caller counted goes on top of what the
      // locked read found, so a concurrent hook's call is not forgotten. See
      // `loadedCalls` above for why this one count is merged differently.
      //
      // Floored by the snapshot, so the count stays monotonic if the state file
      // was cleared between load and save; and a snapshot this module never
      // handed out contributes nothing, which keeps a hand-built state (every
      // caller in the tests) behaving exactly as it did.
      toolCalls: Math.max(
        (Number(current.toolCalls) || 0) + countedBy(state),
        Number(state.toolCalls) || 0
      ),
      seenUrls: { ...(current.seenUrls || {}), ...(state.seenUrls || {}) },
      // The Stop hook's harvest nudge, held for the next turn (adapter.mjs
      // harvestDeferred). The caller that SET or CLEARED it wins; a caller that
      // never touched it keeps whatever is stored, so a concurrent post-tool
      // that loaded before Stop wrote cannot erase it.
      pendingHarvest: changedHarvest(state)
        ? (state.pendingHarvest ?? null)
        : (current.pendingHarvest ?? null),
      // A caller that classified a prompt names it; one that did not keeps the stored key.
      promptKey:
        typeof state.promptKey === 'string' ? state.promptKey : (current.promptKey ?? null),
      // The latest output per repeated call (repeats.mjs): by key, the later call wins.
      repeats: (() => {
        const out = { ...(current.repeats || {}) };
        for (const [id, entry] of Object.entries(state.repeats || {}))
          if (!out[id] || Number(entry?.call) >= Number(out[id]?.call)) out[id] = entry;
        return out;
      })(),
      // An inventory is a point-in-time observation, not an append-only set.
      // Union would resurrect a tool after a newer host payload explicitly
      // reported an empty or reduced catalog. Latest evidence wins, including
      // a proven empty list.
      ...(() => {
        const mineAt = Number(state.optimizerToolsObservedAt) || 0;
        const theirsAt = Number(current.optimizerToolsObservedAt) || 0;
        const mineWins = mineAt >= theirsAt && mineAt > 0;
        return {
          optimizerTools: mineWins
            ? [...(state.optimizerTools || [])]
            : [...(current.optimizerTools || [])],
          optimizerToolsObservedAt: mineWins ? mineAt : theirsAt,
        };
      })(),
      forecast: (() => {
        const mine = state.forecast || null;
        const theirs = current.forecast || null;
        const stamp = (f) =>
          Number.isFinite(f?.checkedAt) ? f.checkedAt : null;
        if (stamp(mine) === null) return theirs;
        if (stamp(theirs) === null) return mine;
        return stamp(mine) >= stamp(theirs) ? mine : theirs;
      })(),
    };

    // Write-then-rename so a reader never observes a half-written file.
    writeAtomically(statePath(sessionId, agent), JSON.stringify(merged));
    // Counted and persisted, so the second save of one pre-tool call -- the
    // router saves for a subagent briefing and again for its verdict -- adds
    // nothing. After the rename, because a throw above leaves the delta owed.
    if (loadedCalls.has(state)) {
      loadedCalls.set(state, Number(state.toolCalls) || 0);
    }
    // Likewise the task class: what this caller counted or moved is now on disk.
    if (loadedTaskClass.has(state)) {
      loadedTaskClass.set(state, validTaskClass(state.taskClass));
    }
  } catch {
    // State is an optimization, not a requirement. Losing it degrades re-read
    // detection to size-only -- the old behaviour -- and never blocks anyone.
  } finally {
    if (lock) {
      try {
        unlinkSync(lock);
      } catch {
        // Already gone; nothing to release.
      }
    }
  }
}

/**
 * Forgets which files the session has read, keeping the rest of its state.
 *
 * SEPARATE FROM `saveState` BECAUSE saveState CANNOT SHRINK `seen`. It merges --
 * `{ ...current.seen, ...state.seen }` -- deliberately, so two concurrent hook
 * processes cannot erase each other's additions. Passing `seen: {}` through it
 * therefore does nothing at all: the merge restores every key. That was the first
 * attempt at this, and the test caught it.
 *
 * The one caller is the PreCompact hook. `seen` is what licenses the router to
 * refuse a Read with "unchanged since you last read it -- use what you already
 * have", which is a claim about the READER's context, and compaction is exactly the
 * event that empties it. Uncleared, the hook withholds content the model no longer
 * holds for the rest of the session.
 *
 * Same lock and write-then-rename discipline as saveState: a reader must never see a
 * half-written file, and a missed lock skips the write rather than racing it.
 */
/** Rename errors Windows raises, briefly, while another process has the target open. */
const TRANSIENT_RENAME_CODES = new Set(['EPERM', 'EBUSY', 'EACCES']);

/**
 * Writes `text` to `target` through a temporary file and a rename, so a reader never sees a half-written file.
 *
 * WHY THE RETRY AND THE CLEANUP. Readers of a state file take no lock, and on Windows a rename onto a file another
 * process has open fails with EPERM / EBUSY / EACCES until that reader closes it -- a few milliseconds. The callers
 * swallow every error (state is an optimization), so one failed rename silently DROPPED that write, and its
 * `<state>.json.<pid>.tmp` stayed on disk for good: sixteen of them had accumulated over two days in one state
 * directory. A transient refusal is now retried with a short backoff, and the temporary file is removed on every
 * exit path, so a write that still fails leaves nothing behind and is reported to the caller by its throw.
 *
 * @param {string} target the file to replace.
 * @param {string} text its new contents.
 * @param {{ rename?: (from: string, to: string) => void, attempts?: number }} [io] test seam; defaults to fs.
 */
export function writeAtomically(target, text, { rename = renameSync, attempts = 5 } = {}) {
  const temporary = `${target}.${process.pid}.tmp`;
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

export function clearSeen(sessionId, agent, { anchors = false, now = Date.now() } = {}) {
  let lock = null;
  try {
    mkdirSync(stateRoot(), { recursive: true, mode: 0o700 });
    lock = takeLock(sessionId, agent);
    if (!lock) return false;

    const current = loadState(sessionId, agent);
    const cleared = { ...current, seen: {} };
    // IN THE SAME LOCKED WRITE, so no save can land between "cleared" and
    // "remembered". A compaction is followed by SessionStart with no tool call
    // between them: `seen` is empty by then, and restoration starts from these.
    if (anchors) {
      const paths = Object.keys(current.seen || {}).slice(-MAX_COMPACTION_ANCHORS);
      // Timestamped even when empty: a snapshot loaded before this clear may
      // still hold an older set, and only a newer record outranks it in the merge.
      cleared.compactionAnchors = { paths, at: now };
    }

    writeAtomically(statePath(sessionId, agent), JSON.stringify(cleared));
    return true;
  } catch {
    // Same rule as saveState: state is an optimization and must never fail a
    // compaction. Not clearing degrades to the old behaviour.
    return false;
  } finally {
    if (lock) {
      try {
        unlinkSync(lock);
      } catch {
        // Already gone; nothing to release.
      }
    }
  }
}

/** Best-effort exclusive lock. Returns the lock path, or null if not acquired. */
/**
 * Sleeps synchronously.
 *
 * These hooks are single-shot processes that must reach a decision before they
 * return, so there is no event loop to yield to and nothing to await. Atomics
 * on a throwaway SharedArrayBuffer is the standard way to block a worker for a
 * bounded time without burning the CPU.
 */
function sleepSync(ms) {
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  } catch {
    // SharedArrayBuffer unavailable under some policies. The caller still makes
    // progress; it simply retries sooner.
  }
}

/** Best-effort exclusive lock. Returns the lock path, or null if not acquired. */
function takeLock(
  sessionId,
  agent,
  { attempts = 20, staleMs = 5000, waitMs = 15 } = {}
) {
  // Locks the file it actually guards. Scoping the state per agent while leaving
  // the lock on the session path would serialise every agent on one lock AND
  // protect the wrong file -- two agents could then interleave a
  // read-modify-write on their own states while holding a lock on neither.
  const path = `${statePath(sessionId, agent)}.lock`;
  for (let i = 0; i < attempts; i++) {
    try {
      const fd = openSync(path, 'wx', 0o600);
      closeSync(fd);
      return path;
    } catch {
      // A lock left behind by a killed process would otherwise block every
      // future write for the life of the session.
      try {
        if (Date.now() - statSync(path).mtimeMs > staleMs) {
          unlinkSync(path);
          continue; // Retry immediately; the holder is gone.
        }
      } catch {
        // Raced with the holder releasing it; retry immediately.
        continue;
      }

      // A LIVE holder. Waiting is the whole point: the previous loop retried
      // 20 times with no delay, so it exhausted in microseconds and the caller
      // fell through to an unlocked write. Backing off actually lets the holder
      // finish -- a state write is a few milliseconds -- which is the
      // difference between contending and merely pretending to.
      if (i < attempts - 1) sleepSync(waitMs);
    }
  }
  return null;
}

/**
 * Records that a target was denied, and reports whether this is a REPEAT.
 *
 * The caller must allow any repeat through. That single rule is what bounds the
 * cost of every failure mode in this system: if the MCP server is not
 * installed, is misconfigured, or the model simply cannot work out how to call
 * it, the agent loses exactly one turn per target and then continues normally.
 */
export function alreadyDenied(state, key) {
  const seen = Boolean(state.denied[key]);
  state.denied[key] = true;
  return seen;
}

/* ------------------------------------------------------------------ *
 * Hook responses
 * ------------------------------------------------------------------ */

/**
 * Context that rides on whatever this invocation emits, set at most once.
 *
 * A subagent's briefing has to arrive on its FIRST tool call, and the router has
 * a dozen exits -- allow, rewrite, deny, each from a different branch. Carrying
 * it here means every one of them delivers it, rather than the one branch that
 * happened to be edited.
 */
let precedingContext = null;

/** Puts `text` ahead of anything this invocation emits. */
export function precedeWith(text) {
  precedingContext = text || null;
}

function withPreceding(text) {
  return [precedingContext, text].filter(Boolean).join('\n\n') || null;
}

/**
 * Whether the payload comes from a subagent rather than the main session.
 *
 * Claude Code keeps a subagent's transcript under `<session>/subagents/`, and
 * newer versions also send `agent_id`. Either is enough; neither means the main
 * session, where SessionStart has already said everything.
 */
/**
 * The scope one agent's hook state is kept under.
 *
 * `transcript_path` alone is not per agent: a Claude Code subagent's hook
 * payload can carry its parent's transcript with its own `agent_id`, so a
 * subagent's edits were counted into the main session's state and the main
 * session's Stop asked it to harvest files only the subagent had touched --
 * blocking every idle turn of the coordinator while its agents worked. The
 * agent id, when sent, separates them; without one this is the transcript,
 * as before.
 */
export function stateScope(raw, transcriptPath) {
  const transcript =
    transcriptPath ?? raw?.transcript_path ?? raw?.transcriptPath ?? null;
  const agent = raw?.agent_id ?? raw?.agentId;
  if (typeof agent !== 'string' || agent.length === 0) return transcript;
  return `${transcript ?? ''}#agent:${agent}`;
}
export function isSubagentPayload(raw) {
  if (raw?.agent_id || raw?.agentId) return true;
  const transcript = String(raw?.transcript_path ?? raw?.transcriptPath ?? '');
  return /[\\/]subagents[\\/]/.test(transcript);
}

// Keep the measured wording until live sessions validate the shorter variant.
export function shortGuidance() {
  return process.env.TOKEN_OPTIMIZER_SHORT_GUIDANCE === '1';
}

/**
 * What a subagent is told on its first tool call, or null once it has been.
 *
 * WHY THIS EXISTS (issue #473, defect 8). SessionStart fires for the main
 * session only, so its guidance reached 0 of 47 workflow subagents, and those
 * agents read files through the shell 2,071 times against 9 `Read` calls. The
 * briefing is short on purpose: it is paid for on every later turn of the agent.
 *
 * It names the optimizer tools CONDITIONALLY. A hooks-only install has no MCP
 * server, and telling a model to call tools that do not exist cost a measured
 * turn per task when SessionStart did it.
 */
export function subagentBriefing(raw, state) {
  if (!isSubagentPayload(raw) || state.subagentBriefed) return null;
  state.subagentBriefed = true;
  // NO TOOL LOADS. A subagent's optimizer tools are deferred, and loading one
  // with ToolSearch changes the tools array -- the very front of the prompt --
  // so the next call re-writes the agent's whole cached context. Captured on a
  // 10-agent campaign run: 54 such loads, each followed by a full re-write
  // (26k of 64k characters still matching), for 5k characters of smart_read
  // output. This briefing used to ask for exactly that load, and for
  // wiki_write, which is deferred too. Large Read, Grep and Bash output is
  // compacted by the hooks without any tool choice, and what agents learn is
  // recorded mechanically (the sibling blackboard), so neither load pays.
  // SEARCHES BATCHED, NOT ROUTED. The previous wording ("search with Grep/Glob
  // rather than grep -r ... use files_with_matches first") moved agents from
  // one batched shell search to one Grep per turn, and every extra turn
  // re-reads the whole context. Measured on the exploration benchmark (n=5 per
  // arm): 70.2% of control's cost with this line against 77.2% with the old two.
  if (!shortGuidance()) {
    return [
      'Token Optimizer (shown once to this agent). Everything you read stays in context and is paid for again on every later turn, so:',
      '- Bound what you read and search: a line range rather than a whole file, a narrowed search with a result limit rather than an unbounded one. Several searches belong in ONE call (one Bash command, or several tool calls in one turn), not one per turn.',
      '- Do not load optimizer tools (smart_read, smart_grep, smart_glob, wiki_*) with ToolSearch: each load re-writes your cached context and the built-in tools already cover them.',
      '- Each turn re-reads your whole context, so batch independent commands into one call rather than running them one per turn.',
      ...(repoAskEnabled()
        ? ['- To find where a name is defined, what calls it, or what an issue or PR says, run `repo_ask "<question>"` in Bash: a few lines instead of reading files.']
        : []),
      '- Keep your final report short: it is the only part your caller reads.',
    ].join('\n');
  }
  return [
    'Token Optimizer (shown once to this agent). Every turn pays to reread all context.',
    '- Read line ranges. Narrow searches and limit results.',
    '- Run independent searches in ONE turn (one Bash command or parallel calls) and batch independent commands into one call.',
    '- Do not load optimizer tools (smart_read, smart_grep, smart_glob, wiki_*) with ToolSearch. Each load rewrites cached context. Use built-ins.',
    ...(repoAskEnabled()
      ? ['- For definitions, callers, issues or PRs, get a short answer with `repo_ask "<question>"` in Bash.']
      : []),
    '- Keep the final report short. Your caller sees only that.',
  ].join('\n');
}

/** How many single, unbatched shell commands in a row earn the nudge. */
export const BATCH_NUDGE_AFTER = 6;

/**
 * A shell command that runs ONE thing: no `&&`, `||`, `;`, pipe or newline
 * outside quotes. A pipeline is still one turn of work, so it is not "single"
 * in the sense that matters -- but a pipe is also a sign of batching, and the
 * nudge is about turns, so piped commands reset the run as well.
 */
export function isSingleCommand(command) {
  if (typeof command !== 'string' || !command.trim()) return false;
  let quote = null;
  for (let i = 0; i < command.length; i++) {
    const c = command[i];
    if (quote) {
      if (c === quote && command[i - 1] !== '\\') quote = null;
    } else if (c === '"' || c === "'") quote = c;
    else if (c === ';' || c === '\n' || c === '|' || c === '&') return false;
  }
  return true;
}

/**
 * Once per agent: "you are running one command per turn".
 *
 * EACH TURN RE-READS THE WHOLE CONTEXT. Measured on 2026-10-20: nine workflow
 * agents started at ~56k tokens and took 105 turns between them, so 5.36M of
 * 7.39M tokens were re-reads of that baseline, against 66k of tool output --
 * and the transcripts show runs of one short command per turn (a status, a
 * log, a grep) that one batched call would have answered. The briefing says to
 * batch; this says it at the moment it is not happening, once, and then stays
 * quiet.
 */
export function batchingNudge(payload, state) {
  if (payload?.tool_name !== 'Bash') return null;
  if (!isSingleCommand(payload.tool_input?.command)) {
    state.singleRun = 0;
    return null;
  }
  state.singleRun = (Number(state.singleRun) || 0) + 1;
  if (state.batchNudged || state.singleRun < BATCH_NUDGE_AFTER) return null;
  state.batchNudged = true;
  if (!shortGuidance()) {
    return (
      `That is ${state.singleRun} single shell commands in a row, one per turn. Every turn re-reads ` +
      'this whole conversation, so batch independent commands into one call (`a && b`, `a; b`) ' +
      'and run dependent ones in one script.'
    );
  }
  return (
    `${state.singleRun} single shell commands in a row. To avoid rereading context each turn, ` +
    'batch independent commands in one call (`a; b`) ' +
    'and run dependent ones in one script.'
  );
}

/** Emits nothing and exits 0 -- the normal permission flow proceeds. */
export function allow() {
  if (precedingContext) allowWithContext(null);
  process.exit(0);
}

/**
 * Allows the call AND hands the model something it did not ask for.
 *
 * This is the delivery half of the knowledge graph, and it had no
 * implementation. `forTouch` -- the just-in-time injection the design calls
 * "where the win lands" -- was imported by nothing outside its own test, so a
 * finding could only ever reach a model through a REFUSAL. Measured across a
 * full working session on three real projects: 4,053 capture events, 2,063
 * reads, and findings served exactly twice. The graph was writing knowledge it
 * had no way to deliver.
 *
 * `additionalContext` rather than a `permissionDecisionReason`, because the call
 * is not being judged -- it is proceeding, and this rides along with it. Nothing
 * is emitted when there is nothing to say, so the common path stays a bare
 * exit(0).
 */
/**
 * A hook's output with whatever the runtime resolver must deliver on it -- the
 * one-time "restart to finish updating" note (runtime-switch.mjs). Identity
 * when there is nothing to add.
 */
export function decorateOutput(output) {
  const decorate = globalThis.__tokenOptimizerDecorate;
  return typeof decorate === 'function' ? decorate(output) : output;
}

export function allowWithContext(context) {
  context = withPreceding(context);
  if (context) {
    const output = decorateOutput({
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        additionalContext: context,
      },
    });
    const serialized = JSON.stringify(output);
    noteHookOutput(output, Buffer.byteLength(serialized, 'utf8'));
    process.stdout.write(serialized);
  }
  process.exit(0);
}

/**
 * Lets the call run, but with a rewritten input -- the zero-turn alternative to
 * a refusal.
 *
 * `updatedInput` is a real PreToolUse field and the rewritten call really runs;
 * docs/superpowers/spikes/2026-08-30-posttooluse-rewrite.md has the end-to-end
 * verification. This emitter is what makes it usable. A refusal costs about one
 * extra turn, and turns are the whole measured deficit -- 12.6 to 20.9 under
 * enforcement, for a task-mean 1.633x -- so a bound applied here is free where
 * the same bound applied by refusing is not.
 *
 * The notice rides along as `additionalContext` rather than being baked into
 * the command, so the command's own output is never mangled to carry a message.
 *
 * IT IS NOT OPTIONAL. The spike's model noticed an unannounced rewrite and
 * distrusted the result -- "the output does not match the command ... I'm
 * reporting what I actually received" -- and a model that distrusts its output
 * re-runs the command, spending the exact turn this exists to save.
 */
/**
 * Writes our answer to stdout and stops, without losing the tail of it.
 *
 * `process.stdout.write()` FOLLOWED BY `process.exit()` IS A TRUNCATION BUG.
 * When stdout is a pipe -- which it always is here, because the client reads
 * our answer -- Node's write is asynchronous, and `process.exit` terminates
 * immediately without draining what is still queued. The host then receives
 * half a JSON document, fails to parse it, and drops the whole decision:
 * `updatedInput` never arrives and the command runs unbounded. The larger the
 * answer the likelier it is, so the rewrites -- our longest outputs -- are the
 * most exposed.
 *
 * `writeSync` on the file descriptor does not queue, so by the time it returns
 * the bytes are gone. The exit is kept exactly as it was: callers rely on this
 * function not returning, and switching to `process.exitCode` would let
 * execution fall through and emit a SECOND decision.
 *
 * EAGAIN means the pipe is momentarily full on a non-blocking descriptor, not
 * that anything failed, so the write is retried after a real pause -- a bare
 * retry loop would spin a core against a slow reader. EPIPE means the reader
 * has gone; there is nobody left to tell.
 */
function emitAndExit(serialized) {
  if (typeof globalThis.__tokenOptimizerDecorate === 'function') {
    try {
      serialized = JSON.stringify(decorateOutput(JSON.parse(serialized)));
    } catch {
      // Not ours to reshape: deliver it as built.
    }
  }
  const buffer = Buffer.from(serialized, 'utf8');
  let written = 0;

  while (written < buffer.length) {
    try {
      written += writeSync(1, buffer, written, buffer.length - written);
    } catch (error) {
      if (error?.code === 'EAGAIN') {
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1);
        continue;
      }
      // EPIPE, a closed descriptor, anything else: the answer cannot be
      // delivered and there is no second channel to complain on.
      break;
    }
  }

  process.exit(0);
}

export function allowWithRewrite(updatedInput, notice) {
  notice = withPreceding(notice);
  const output = {
    hookSpecificOutput: {
      hookEventName: 'PreToolUse',
      permissionDecision: 'allow',
      permissionDecisionReason: 'token-optimizer bounded this output',
      updatedInput,
      ...(notice ? { additionalContext: notice } : {}),
    },
  };
  const serialized = JSON.stringify(output);
  noteHookOutput(output, Buffer.byteLength(serialized, 'utf8'));
  emitAndExit(serialized);
}

/**
 * Blocks the call and tells the model exactly what to call instead.
 *
 * The reason string is the whole user interface of this product for an agent.
 * It names the replacement tool AND its arguments, because a denial that only
 * says "use the optimized tool" gets met with a retry of the same call.
 */
export function deny(reason) {
  reason = withPreceding(reason);
  const output = {
    hookSpecificOutput: {
      hookEventName: 'PreToolUse',
      permissionDecision: 'deny',
      permissionDecisionReason: withEscape(reason),
    },
  };
  const serialized = JSON.stringify(output);
  noteHookOutput(output, Buffer.byteLength(serialized, 'utf8'));
  emitAndExit(serialized);
}

/**
 * The off switch, carried by the thing doing the blocking.
 *
 * ENFORCEMENT THAT HIDES ITS OWN DISABLE IS COERCIVE. We ask people to install
 * hooks that refuse their tool calls; the least we can do is put the way out in
 * the refusal itself, where somebody who is being blocked will actually see it,
 * rather than in a README they are not reading at the moment they need it. It
 * costs a dozen tokens and turns an imposition into a default they are choosing
 * to keep.
 *
 * Appended once. A reason that already names it -- because it came from a
 * remedy rule that says so -- is left as it is.
 *
 * REFUSALS ONLY. It used to ride on every advisory too -- the subagent
 * briefing, a recalled finding, a bounding notice -- where nothing was refused,
 * so "assist stops refusals" told an agent already in assist to switch to
 * assist, on every injection. The blind-control harness had to strip it back
 * out to measure the injection itself.
 */
export function withEscape(reason) {
  const text = String(reason || '');
  if (text.includes('TOKEN_OPTIMIZER_MODE')) return text;
  // ASSIST, NOT OFF. This named `off` as the way to stop refusals, but `off`
  // stops the whole product -- routing, bounding, retrieval, harvest -- and it is
  // what an agent being refused reaches for and writes into settings. One machine
  // ran with it for four weeks after a session did exactly that. `assist` is the
  // escape the sentence actually promised: everything on, no refusals.
  return `${text} (Not what you wanted? TOKEN_OPTIMIZER_MODE=assist stops refusals and keeps everything else on.)`;
}

/** Lets the call through, attaching a note the model sees. */
export function advise(context) {
  const output = {
    hookSpecificOutput: {
      hookEventName: 'PreToolUse',
      additionalContext: withPreceding(context),
    },
  };
  const serialized = JSON.stringify(output);
  noteHookOutput(output, Buffer.byteLength(serialized, 'utf8'));
  emitAndExit(serialized);
}

/**
 * Applies the configured mode to a decision.
 *
 * Every call site routes through here so that `advise` mode is guaranteed to be
 * non-blocking everywhere, rather than depending on each hook remembering to
 * check. `deniedBefore` collapses to an advisory for the reason above.
 */
export function enforce(reason, deniedBefore) {
  const current = mode();
  // assist allows SILENTLY, like off and unlike advise: an advisory still
  // spends context on every matched call, which is the cost assist exists to
  // avoid while keeping the graph running.
  if (current === MODE_OFF || current === MODE_ASSIST) allow();
  if (current === MODE_ADVISE || deniedBefore) advise(reason);
  deny(reason);
}

/**
 * Reads and parses the hook payload from stdin, or null when unusable.
 *
 * BOUNDED, because fail-open does not cover a stall. Every entry point wraps
 * this in a catch that allows the call on a throw -- but a host that opens the
 * pipe and never closes it produces no throw at all, just a hook that waits
 * forever while the user's tool call hangs behind it. A hung optimizer is worse
 * than an absent one, so the wait has a ceiling and expiring it is treated
 * exactly like unusable input.
 */
export async function readPayloadResult({
  timeoutMs = 1500,
  maxBytes = 8_000_000,
} = {}) {
  // The entry point's runtime resolver (runtime-switch.mjs) may have drained
  // stdin already to learn the session and tool call; it hands the payload on.
  const handed = globalThis.__tokenOptimizerStdin;
  if (handed) {
    if (handed.raw === null) return { payload: null, status: handed.status, bytes: handed.bytes };
    if (!handed.raw.trim()) return { payload: null, status: 'empty_input', bytes: handed.bytes };
    try {
      return { payload: JSON.parse(handed.raw), status: 'ok', bytes: handed.bytes };
    } catch {
      return { payload: null, status: 'invalid_json', bytes: handed.bytes };
    }
  }
  const chunks = [];
  let size = 0;
  let inputStatus = 'pending';

  const raw = await new Promise((resolve) => {
    const onData = (chunk) => {
      size += Buffer.byteLength(chunk, 'utf8');
      // A payload this large is not a tool call; refusing to buffer it
      // unboundedly keeps a hook from becoming a memory problem.
      if (size > maxBytes) {
        inputStatus = 'too_large';
        finish(null);
        return;
      }
      chunks.push(chunk);
    };
    const onEnd = () => {
      inputStatus = 'received';
      finish(chunks.join(''));
    };
    const onError = () => {
      inputStatus = 'input_error';
      finish(null);
    };

    // Listeners are REMOVED on every exit path. Leaving them attached after the
    // timeout wins means a late chunk keeps growing a buffer nobody will read,
    // and holds the stream referenced so the process cannot exit cleanly.
    function finish(value) {
      clearTimeout(timer);
      process.stdin.off('data', onData);
      process.stdin.off('end', onEnd);
      process.stdin.off('error', onError);
      process.stdin.pause();
      resolve(value);
    }

    const timer = setTimeout(() => {
      inputStatus = 'timeout';
      finish(null);
    }, timeoutMs);
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', onData);
    process.stdin.on('end', onEnd);
    process.stdin.on('error', onError);
  });

  if (raw === null) return { payload: null, status: inputStatus, bytes: size };
  if (!raw.trim()) return { payload: null, status: 'empty_input', bytes: size };
  try {
    return { payload: JSON.parse(raw), status: 'ok', bytes: size };
  } catch {
    return { payload: null, status: 'invalid_json', bytes: size };
  }
}
