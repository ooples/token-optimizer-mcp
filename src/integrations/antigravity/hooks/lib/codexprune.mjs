// GENERATED FILE -- do not edit.
// Source of truth: src/hooks-core/codexprune.mjs. Regenerate with `npm run sync:hooks`.
/**
 * Learned capability pruning for Codex: switch off the built-in capabilities a
 * repository never uses, so their definitions stop riding on every request.
 *
 * WHY. Codex sends its sub-agent tools (spawn_agent, followup_task, wait_agent,
 * send_message, list_agents, interrupt_agent) and their role instructions with
 * every request. Measured with `codex debug prompt-input` on codex-cli 0.167.0
 * in a trusted project: 72078 bytes of prompt input, 60579 with the two
 * multi-agent switches below written to the project's `.codex/config.toml` --
 * 16% of the standing prefix, re-read on every turn of every session. Across 50
 * real sessions on this machine the sub-agent tools were never called once.
 * tool_suggest, apps and sleep_tool (2026-11-08) cut a further 7.3%, measured
 * from a trusted project's config.toml; see CODEX_CAPABILITIES.
 *
 * HOW IT DIFFERS FROM CLAUDE CODE PRUNING (toolprune.mjs). Codex has no
 * per-tool deny list; it has capability switches. So the unit here is a
 * capability -- a set of tools plus the config keys that remove them -- and
 * the decision is the same evidence rule toolprune uses (unused over
 * `evidence` prompts across `minSessions` sessions, or over `sessions`
 * sessions), on the same store shape, with the same automatic restore: a
 * session in which the capability was used anyway, or whose person asked for
 * it in words ("spawn sub-agents", a screenshot path), gives it back for good.
 *
 * WHERE IT WRITES. A managed block at the top of `<repo>/.codex/config.toml`,
 * as root-level dotted keys. Codex reads project config only for a project
 * marked trusted in `~/.codex/config.toml` (verified: the same file in an
 * untrusted repository changed nothing), so an untrusted project stays a
 * proposal and status says why. The file is never touched when:
 *   * it is tracked by git -- that is the team's config, not this machine's;
 *   * it already configures a table this block needs ([features], [agents]):
 *     TOML forbids defining a table twice, and a broken config.toml would stop
 *     Codex starting at all;
 *   * it is a symlink.
 * A file this module creates is added to `.git/info/exclude`.
 *
 * Codex reads its config when a session starts, so a write never changes a
 * session that is already running; no idle wait is needed.
 *
 * Configuration: the TOKEN_OPTIMIZER_TOOLPRUNE* variables (toolprune.mjs).
 */

import { execFileSync, spawn } from 'node:child_process';
import { closeSync, existsSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, statSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, resolve as resolvePath } from 'node:path';
import { fileURLToPath } from 'node:url';
import { writeAtomically } from './policy.mjs';
import {
  candidates,
  costUnitsOf,
  excludeFromGit,
  foldSession,
  loadStore,
  MAX_FOLD_BYTES,
  saveStore,
  storePath,
  takeNotice,
  toolpruneSettings,
} from './toolprune.mjs';
import { ledgerPath, readTaskEvents, recordOutcomes, withMeasureLock } from './task-ledger.mjs';

export const CODEX_STORE_FILE = 'codexprune.json';
export const CONFIG_RELATIVE = '.codex/config.toml';
export const BLOCK_BEGIN = '# >>> token-optimizer: capabilities this repository never used. Undo: token-optimizer-learned toolprune restore --codex';
export const BLOCK_END = '# <<< token-optimizer';
/** Sessions older than this are not read at all. */
export const SESSION_MAX_AGE_MS = 60 * 24 * 60 * 60 * 1000;

const COLLABORATION_TOOLS = new Set([
  'spawn_agent', 'followup_task', 'wait_agent', 'send_message', 'list_agents', 'interrupt_agent',
  // Names earlier Codex releases used for the same tools.
  'send_input', 'close_agent', 'resume_agent',
]);

/**
 * The capabilities Codex can switch off, the evidence that one was used, and
 * the words that mean the person wants it. Each `keys` entry is written as
 * `table.key = false`.
 */
export const CODEX_CAPABILITIES = Object.freeze([
  Object.freeze({
    id: 'multi_agent',
    keys: Object.freeze([['features', 'multi_agent'], ['agents', 'enabled']]),
    tools: COLLABORATION_TOOLS,
    namespace: 'collaboration',
    // Agent-specific phrasing only: a restore is permanent, so "run the tests
    // in parallel" or "spawn a process" must not cost this repository the saving.
    mention: /\b(?:sub-?agents?|multi-?agents?|spawn_agent|spawn[ ](?:an? |some |\d+ |more )?(?:sub-?)?agents?|parallel agents?|agents? in parallel)\b/i,
  }),
  Object.freeze({
    id: 'view_image',
    keys: Object.freeze([['features', 'view_image']]),
    tools: new Set(['view_image']),
    namespace: null,
    itemType: 'ImageView',
    mention: /\.(?:png|jpe?g|gif|webp|bmp)\b|\bscreenshots?\b/i,
  }),
  // Measured with `codex debug prompt-input` on 0.167.0 (71,679 bytes baseline):
  //   tool_suggest -2,159: request_plugin_install plus a <recommended_plugins>
  //     advert for plugins that are NOT installed -- no use to the repository.
  //   apps -4,335: the ChatGPT apps deferred namespaces (mcp__codex_apps__*)
  //     plus that same advert.
  //   sleep_tool -881: the clock.sleep tool.
  // NOT `plugins`: it also drops the skills instructions, which would take
  // this package's own Codex skill with it.
  Object.freeze({
    id: 'tool_suggest',
    keys: Object.freeze([['features', 'tool_suggest']]),
    tools: new Set(['request_plugin_install']),
    namespace: null,
    mention: /\brequest_plugin_install\b|\brecommended plugins?\b|\binstall (?:the |a |an )?[\w.-]+ plugin\b|\bplugins? to install\b/i,
  }),
  Object.freeze({
    id: 'apps',
    keys: Object.freeze([['features', 'apps']]),
    tools: new Set(),
    namespace: null,
    // Calls arrive as `_search_issues` in namespace `mcp__codex_apps__github`.
    namespacePrefix: 'mcp__codex_apps',
    mention: /\bmcp__codex_apps\b|\bchatgpt (?:apps?|spaces?|connectors?)\b|\bcodex apps?\b|\bconnectors?\b/i,
  }),
  Object.freeze({
    id: 'sleep_tool',
    keys: Object.freeze([['features', 'sleep_tool']]),
    tools: new Set(['sleep']),
    namespace: 'clock',
    // Not "wait" or "poll" on their own: the shell can sleep too, and a restore is permanent.
    mention: /\bclock\.sleep\b|\bsleep tool\b|\bwait (?:for )?\d+\s*(?:ms|s|secs?|seconds?|mins?|minutes?)\b/i,
  }),
]);

const capabilityById = new Map(CODEX_CAPABILITIES.map((cap) => [cap.id, cap]));

export function codexHome(env = process.env) {
  return env.CODEX_HOME || join(homedir(), '.codex');
}

// Windows paths compare case-insensitively; Codex lower-cases its trust keys there.
const norm = (path) => {
  const full = resolvePath(String(path)).replace(/[\\/]+$/, '');
  return process.platform === 'win32' ? full.toLowerCase() : full;
};

/**
 * True when a session launched in `cwd` belongs to the project at `root`:
 * `cwd` is inside it and no nearer repository claims it first. Without the
 * second rule a home-directory store would fold every repository's sessions.
 */
export function belongsTo(cwd, root) {
  const target = norm(root);
  // An unrooted launch directory (learnedLocation) owns only its own sessions.
  if (!existsSync(join(root, '.git'))) return norm(cwd) === target;
  let current = resolvePath(String(cwd));
  for (let depth = 0; depth < 64; depth += 1) {
    if (norm(current) === target) return true;
    if (existsSync(join(current, '.git'))) return false;
    const parent = dirname(current);
    if (parent === current) return false;
    current = parent;
  }
  return false;
}

// ---------------------------------------------------------------------------
// Reading one rollout.

function readHead(path, bytes = 512 * 1024) {
  let fd;
  try {
    fd = openSync(path, 'r');
    const buffer = Buffer.alloc(bytes);
    const read = readSync(fd, buffer, 0, bytes, 0);
    return buffer.subarray(0, read).toString('utf8');
  } catch {
    return '';
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/** The session id and working directory from a rollout's first line. */
export function rolloutMeta(path) {
  const head = readHead(path);
  const newline = head.indexOf('\n');
  if (newline < 0) return null;
  try {
    const first = JSON.parse(head.slice(0, newline));
    if (first?.type !== 'session_meta') return null;
    const id = first.payload?.id ?? first.payload?.session_id;
    const cwd = first.payload?.cwd;
    return id && cwd ? { id: String(id), cwd: String(cwd) } : null;
  } catch {
    return null;
  }
}

function bareName(name) {
  const text = String(name || '');
  const dot = text.lastIndexOf('.');
  return dot >= 0 ? text.slice(dot + 1) : text;
}

function namespaceOf(name) {
  const text = String(name || '');
  const dot = text.lastIndexOf('.');
  return dot >= 0 ? text.slice(0, dot) : '';
}

/** Which capability a tool call belongs to, or null. */
export function capabilityOfCall(name, namespace = '') {
  const space = namespace || namespaceOf(name);
  const bare = bareName(name);
  for (const cap of CODEX_CAPABILITIES) {
    if (cap.namespacePrefix && (String(space).startsWith(cap.namespacePrefix) || String(name).startsWith(cap.namespacePrefix))) return cap.id;
  }
  // An MCP server's own `send_message` is not a sub-agent tool.
  if (String(space).startsWith('mcp__') || String(name).startsWith('mcp__')) return null;
  for (const cap of CODEX_CAPABILITIES) {
    if (!cap.tools.has(bare)) continue;
    if (space && cap.namespace && space !== cap.namespace && space !== 'functions') continue;
    return cap.id;
  }
  return null;
}

function promptText(item) {
  const content = Array.isArray(item?.content) ? item.content : [];
  return content
    .filter((block) => block?.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text)
    .join('\n');
}

const IMAGE_BLOCK = /^(?:image|local_image|input_image)$/;

/**
 * What one Codex rollout says: typed prompts, capabilities used, and
 * capabilities among `mentionCandidates` the person asked for. Ids only; no
 * text leaves this function.
 */
export function codexSessionUsage(path, { maxBytes = MAX_FOLD_BYTES, mentionCandidates = [] } = {}) {
  let text;
  try {
    const size = statSync(path).size;
    text = size > maxBytes ? readFileSync(path, 'utf8').slice(-maxBytes) : readFileSync(path, 'utf8');
  } catch {
    return null;
  }
  const used = new Set();
  const mentioned = new Set();
  const watch = mentionCandidates.map((id) => capabilityById.get(id)).filter(Boolean);
  let typed = 0;
  let fallbackPrompts = 0;
  let lastAt = 0;
  // PER PROMPT, for task classification's ledger (task-ledger.mjs), as
  // toolprune.mjs computes them for Claude Code: each token_count event bills
  // its last call to the prompt open at the time. Codex counts cached input
  // inside input_tokens, so it is split out before costUnitsOf prices it.
  const segments = [];
  let lastTotalKey = null;
  const typedSegments = [];
  const fallbackSegments = [];
  for (const line of text.split('\n')) {
    if (!line) continue;
    let entry;
    try {
      entry = JSON.parse(line);
    } catch {
      continue;
    }
    const at = Date.parse(entry.timestamp || '');
    if (Number.isFinite(at)) lastAt = Math.max(lastAt, at);
    const payload = entry.payload || {};
    if (entry.type === 'response_item') {
      if (payload.type === 'function_call' || payload.type === 'custom_tool_call') {
        const cap = capabilityOfCall(payload.name, payload.namespace);
        if (cap) used.add(cap);
      } else if (payload.type === 'message' && payload.role === 'user') {
        // Older rollouts carry no UserMessage item; count user messages that
        // are not client-written context (AGENTS.md, <environment_context>).
        const body = (Array.isArray(payload.content) ? payload.content : [])
          .map((block) => (typeof block?.text === 'string' ? block.text : ''))
          .join('\n')
          .trim();
        if (body && !/^(?:<|# AGENTS\.md instructions)/.test(body)) {
          fallbackPrompts += 1;
          fallbackSegments.push({ at: Number.isFinite(at) ? at : 0, costUnits: 0, outputTokens: 0 });
        }
      }
      continue;
    }
    if (entry.type === 'event_msg' && payload.type === 'token_count') {
      const last = payload.info?.last_token_usage;
      const open = (typedSegments.length ? typedSegments : fallbackSegments).at(-1);
      // Codex re-sends the stored usage snapshot with rate-limit updates. Only a
      // token_count whose cumulative total advanced is a new call; two calls with
      // identical per-call usage still differ in their cumulative totals.
      const total = payload.info?.total_token_usage;
      const totalKey = total ? [total.input_tokens, total.cached_input_tokens, total.output_tokens, total.reasoning_output_tokens].map((v) => Number(v) || 0).join(':') : null;
      if (totalKey !== null && totalKey === lastTotalKey) continue;
      if (totalKey !== null) lastTotalKey = totalKey;
      if (last && open) {
        const input = Number(last.input_tokens) || 0;
        const cached = Math.min(input, Number(last.cached_input_tokens) || 0);
        const output = Number(last.output_tokens) || 0;
        open.costUnits += costUnitsOf({ input_tokens: input - cached, cache_read_input_tokens: cached, output_tokens: output });
        open.outputTokens += output > 0 ? output : 0;
      }
      continue;
    }
    if (entry.type !== 'event_msg' || payload.type !== 'item_completed') continue;
    const item = payload.item || {};
    if (item.type === 'UserMessage') {
      typed += 1;
      // Costs before the first typed prompt belong to the fallback count's
      // segments; from here on the typed prompts are the segments.
      typedSegments.push({ at: Number.isFinite(at) ? at : 0, costUnits: 0, outputTokens: 0 });
      const said = promptText(item);
      const withImage = (item.content || []).some((block) => IMAGE_BLOCK.test(String(block?.type)));
      for (const cap of watch) {
        if (cap.mention.test(said) || (cap.id === 'view_image' && withImage)) mentioned.add(cap.id);
      }
      continue;
    }
    for (const cap of CODEX_CAPABILITIES) {
      if (cap.itemType && item.type === cap.itemType) used.add(cap.id);
    }
    // Namespaced tools run inside code mode surface as Extension items whose
    // kind is "<namespace>.<tool>".
    if (item.type === 'Extension' && typeof item.kind === 'string') {
      const cap = capabilityOfCall(item.kind);
      if (cap) used.add(cap);
    }
    if (/^Collab/i.test(String(item.type))) used.add('multi_agent');
  }
  segments.push(...(typed ? typedSegments : fallbackSegments));
  return { prompts: typed || fallbackPrompts, used: [...used], mentioned: [...mentioned], lastAt, segments };
}

/** Every rollout under `sessionsDir` touched within `maxAgeMs`, newest last. */
export function listRollouts(sessionsDir, { now = Date.now(), maxAgeMs = SESSION_MAX_AGE_MS } = {}) {
  const out = [];
  const walk = (dir, depth) => {
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const path = join(dir, entry.name);
      if (entry.isDirectory() && depth < 4) walk(path, depth + 1);
      else if (entry.isFile() && entry.name.endsWith('.jsonl')) {
        try {
          const mtimeMs = statSync(path).mtimeMs;
          if (now - mtimeMs <= maxAgeMs) out.push({ path, mtimeMs });
        } catch {
          // Removed while listing.
        }
      }
    }
  };
  walk(sessionsDir, 0);
  return out.sort((a, b) => a.mtimeMs - b.mtimeMs);
}

// ---------------------------------------------------------------------------
// Trust and the config file.

/** Whether `~/.codex/config.toml` marks exactly this project root trusted. */
export function isTrusted(root, { home = codexHome() } = {}) {
  let text;
  try {
    text = readFileSync(join(home, 'config.toml'), 'utf8');
  } catch {
    return false;
  }
  const want = norm(root);
  let current = null;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    const header = line.match(/^\[\s*projects\.(?:'([^']*)'|"((?:[^"\\]|\\.)*)")\s*\]$/);
    if (header) {
      const key = header[1] ?? header[2].replace(/\\\\/g, '\\');
      current = norm(key) === want ? 'match' : null;
      continue;
    }
    if (line.startsWith('[')) {
      current = null;
      continue;
    }
    if (current === 'match' && /^trust_level\s*=\s*["']trusted["']/.test(line)) return true;
  }
  return false;
}

export function configPath(root) {
  return join(root, '.codex', 'config.toml');
}

function isTracked(root, relative) {
  try {
    execFileSync('git', ['ls-files', '--error-unmatch', relative], { cwd: root, stdio: 'ignore', windowsHide: true, timeout: 5000 });
    return true;
  } catch (error) {
    // No answer in time is not "untracked": the file is then left alone.
    return error?.code === 'ETIMEDOUT';
  }
}

/** Split a config file into the user's text and the ids our block switches off. */
export function parseConfig(text) {
  // A CRLF file stays CRLF: a restore must give back exactly what was there.
  const eol = text.includes('\r\n') ? '\r\n' : '\n';
  const lines = text.split(/\r?\n/);
  const begin = lines.findIndex((line) => line.startsWith(BLOCK_BEGIN.slice(0, 30)));
  const end = begin >= 0 ? lines.findIndex((line, index) => index > begin && line.trim() === BLOCK_END) : -1;
  if (begin < 0 || end < 0) {
    const withTargets = (ids) => {
      const separator = ids.length && text ? eol : '';
      return `${renderBlock(ids, eol)}${separator}${text}`;
    };
    return { user: text, owned: [], partial: [], eol, withTargets };
  }
  const block = lines.slice(begin + 1, end);
  // Only root-level lines are assignments: a hand-written multiline string in the block may contain a line that reads
  // like a generated key without being one.
  const assignment = assignmentLines(block);
  const isGeneratedLine = (line, index, keys) => assignment[index] && keys.has(line.trim());
  const entries = new Set(block.filter((_, index) => assignment[index]).map((line) => line.trim()));
  const owned = [];
  // Capabilities with only some of their generated keys left (the rest deleted
  // by hand): not owned, but what remains still switches them off, so an
  // explicit restore must be able to take it out.
  const partial = [];
  const fragments = [];
  for (const cap of CODEX_CAPABILITIES) {
    const present = cap.keys.filter(([table, key]) => entries.has(`${table}.${key} = false`));
    if (present.length === cap.keys.length) owned.push(cap.id);
    else if (present.length) {
      partial.push(cap.id);
      fragments.push(...present);
    }
  }
  // The block is followed by one separating blank line when there is user text.
  const rest = lines.slice(end + 1);
  if (begin === 0 && rest.length > 1 && rest[0] === '') rest.shift();
  const user = [...lines.slice(0, begin), ...rest].join(eol);
  const conflictingFragments = fragments.filter(([table]) => conflictingTableNames(user, [table]).length > 0);
  function removeOwned(ids, partialIds = []) {
    const removedKeys = [...conflictingFragments, ...[...ids, ...partialIds].flatMap((id) => capabilityById.get(id).keys)];
    const keys = new Set(removedKeys.map(([table, key]) => `${table}.${key} = false`));
    const kept = block.filter((line, index) => !isGeneratedLine(line, index, keys));
    return kept.length ? [...lines.slice(0, begin + 1), ...kept, ...lines.slice(end)].join(eol) : user;
  }
  // Adding capabilities rewrites the generated lines of the capabilities it writes and of the owned ones it drops, and
  // keeps every other line in the block (a hand-written `features.apps = false # policy`, a comment, what is left of
  // a hand-edited capability it does not touch) where the user put it, as a removal does.
  const generatedKeys = (ids) =>
    new Set(ids.flatMap((id) => capabilityById.get(id).keys).map(([table, key]) => `${table}.${key} = false`));
  function withTargets(ids) {
    const rewritten = generatedKeys([...new Set([...ids, ...owned])]);
    for (const [table, key] of conflictingFragments) rewritten.add(`${table}.${key} = false`);
    const kept = block.filter((line, index) => !isGeneratedLine(line, index, rewritten));
    const fresh = renderBlock(ids, eol).split(eol).slice(1, -2);
    return [...lines.slice(0, begin + 1), ...fresh, ...kept, ...lines.slice(end)].join(eol);
  }
  // A hand-written assignment in the block that sets one of a capability's keys (`features.sleep_tool = true #
  // policy`): writing the generated line beside it would define the key twice, which Codex refuses to parse.
  const allGenerated = generatedKeys(CODEX_CAPABILITIES.map((cap) => cap.id));
  const handWritten = block.filter((line, index) => assignment[index] && !allGenerated.has(line.trim()));
  function blockDefines(id) {
    return capabilityById
      .get(id)
      .keys.filter(([table, key]) => handWritten.some((line) => new RegExp(`^\\s*${table}\\.${key}\\s*=`).test(line)))
      .map(([table, key]) => `${table}.${key}`);
  }
  return { user, owned, partial, eol, removeOwned, withTargets, blockDefines, hasConflictingFragments: conflictingFragments.length > 0 };
}

/** For each line, whether it is at TOML root level rather than inside a multiline string. */
function assignmentLines(block) {
  let open = null;
  return block.map((line) => {
    if (open) {
      if (line.split(open).length % 2 === 0) open = null;
      return false;
    }
    for (const delimiter of ['"""', "'''"]) {
      if (line.split(delimiter).length % 2 === 0) {
        open = delimiter;
        break;
      }
    }
    return true;
  });
}

/** The tables of `capIds` the user's own text already defines, if any. */
export function conflictingTables(userText, capIds) {
  const tables = new Set(capIds.flatMap((id) => capabilityById.get(id)?.keys.map(([table]) => table) || []));
  return conflictingTableNames(userText, tables);
}

function conflictingTableNames(userText, tables) {
  const hits = [];
  for (const table of tables) {
    const header = new RegExp(`^\\s*\\[\\s*${table}\\s*[\\].]`, 'm');
    const dotted = new RegExp(`^\\s*${table}\\s*[.=]`, 'm');
    if (header.test(userText) || dotted.test(userText)) hits.push(table);
  }
  return hits;
}

export function renderBlock(capIds, eol = '\n') {
  if (!capIds.length) return '';
  const lines = [BLOCK_BEGIN];
  for (const id of capIds) {
    for (const [table, key] of capabilityById.get(id)?.keys || []) lines.push(`${table}.${key} = false`);
  }
  lines.push(BLOCK_END);
  return `${lines.join(eol)}${eol}`;
}

/**
 * Make the managed block switch off exactly `wanted`. The block found in the
 * file, not a remembered list, is what counts as already applied. A null
 * target repairs a legacy apps block. A function selects the owned entries
 * to retain without rewriting the rest of the block.
 * @returns {{ok: true, owned: string[], added: string[], removed: string[], skipped: string[], reason?: string} | {ok: false, reason: string}}
 */
export function writeCodexConfig(root, wanted, { home = codexHome(), checkTracked = isTracked, explicitRestore = false, restoreIds = null } = {}) {
  const path = configPath(root);
  // Launched from the home directory, the "project" file is the global one.
  // A block there would switch the capability off in every repository, on the
  // evidence of this one; that is not this module's call to make.
  if (norm(path) === norm(join(home, 'config.toml'))) {
    return { ok: false, reason: 'the project config here is the global ~/.codex/config.toml' };
  }
  let existed = false;
  let text = '';
  try {
    const info = lstatSync(path);
    if (info.isSymbolicLink()) return { ok: false, reason: '.codex/config.toml is a symlink' };
    existed = true;
    text = readFileSync(path, 'utf8');
  } catch {
    // Not there yet.
  }
  const parsed = parseConfig(text);
  const ownedNow = parsed.owned;
  // A capability whose table the user's own text defines cannot be written:
  // TOML forbids defining a table twice, and Codex refuses to start on an
  // invalid config. That includes one already in the block -- if the user has
  // since added a [features] table, the block entry is taken out, which is
  // what keeps their Codex starting.
  if (wanted === null && !ownedNow.includes('apps')) {
    return { ok: true, owned: ownedNow, added: [], removed: [], skipped: [] };
  }
  const requested = typeof wanted === 'function' ? wanted(ownedNow) : wanted ?? ownedNow;
  const eligible = requested.filter((id) => id !== 'apps');
  const definedInBlock = (id) => parsed.blockDefines?.(id) ?? [];
  const skipped = eligible.filter(
    (id) => conflictingTables(parsed.user, [id]).length || (!ownedNow.includes(id) && definedInBlock(id).length)
  );
  const target = CODEX_CAPABILITIES.map((cap) => cap.id).filter((id) => eligible.includes(id) && !skipped.includes(id));
  const added = target.filter((id) => !ownedNow.includes(id));
  const removed = ownedNow.filter((id) => !target.includes(id));
  const userTables = conflictingTables(parsed.user, skipped);
  const blockKeys = skipped.flatMap(definedInBlock);
  const note = skipped.length
    ? {
        reason: [
          userTables.length ? `.codex/config.toml already configures [${userTables.join('], [')}]` : null,
          blockKeys.length ? `the managed block already sets ${blockKeys.join(', ')} by hand` : null,
        ]
          .filter(Boolean)
          .join('; '),
      }
    : {};
  // An explicit restore also clears the leftover keys of the capabilities it
  // gives back (all of them when restoreIds is empty), keeping everything else.
  const cleared = explicitRestore && restoreIds
    ? parsed.partial.filter((id) => !restoreIds.length || restoreIds.includes(id))
    : [];
  if (!added.length && !removed.length && !cleared.length && !parsed.hasConflictingFragments) {
    return { ok: true, owned: ownedNow, partial: parsed.partial, added, removed, cleared, skipped, ...note };
  }
  if (added.length && !isTrusted(root, { home })) return { ok: false, reason: 'Codex does not trust this project, so it would ignore .codex/config.toml' };
  // A tracked file is the team's: nothing is added to it, and only an explicit restore or the legacy repair (a null
  // target, which only removes our own entries: the apps override and anything a user table now conflicts with)
  // takes something out.
  if (existed && (added.length || (!explicitRestore && wanted !== null)) && checkTracked(root, CONFIG_RELATIVE)) return { ok: false, reason: '.codex/config.toml is tracked by git' };
  // Root-level dotted keys must come before the first table header, so the
  // block always goes at the very top.
  const next = added.length ? parsed.withTargets(target) : parsed.removeOwned(removed, cleared);
  try {
    mkdirSync(dirname(path), { recursive: true });
    writeAtomically(path, next);
  } catch (error) {
    return { ok: false, reason: `could not write .codex/config.toml (${error?.code || 'error'})` };
  }
  if (!existed) excludeFromGit(root, CONFIG_RELATIVE);
  return { ok: true, owned: target, partial: parseConfig(next).partial, added, removed, cleared, skipped, ...note };
}

// ---------------------------------------------------------------------------
// The decision.

function repairLegacyApps(dir, root, options) {
  const result = writeCodexConfig(root, null, options);
  if (!result.ok) return;
  // The file, not the ledger, says what is switched off. Reconciling on every successful read, a no-op included,
  // also corrects a ledger an earlier repair could not save. Pending proposals are the fold's to recompute.
  const switchedOff = new Set([...result.owned, ...(result.partial ?? [])]);
  const store = loadStore(dir, CODEX_STORE_FILE);
  const applied = store.applied.filter((id) => id !== 'apps' && switchedOff.has(id));
  if (applied.length !== store.applied.length) {
    store.applied = applied;
    saveStore(dir, store, CODEX_STORE_FILE);
  }
}

/*
 * WHAT A MEASURE-ONLY CODEX FOLD HAS COSTED, apart from the pruning store, for
 * the same reason as toolprune.mjs's MEASURED_FILE: costing prompts for the
 * task report must not become pruning evidence.
 */
export const CODEX_MEASURED_FILE = 'codexprune-measured.json';

function ledgerSessions(env) {
  let known = null;
  return (id) => {
    known ??= new Set(readTaskEvents(env).map((row) => row.s));
    return known.has(id);
  };
}

/** Per-prompt costs of this project's classified Codex sessions, and nothing else. */
export function runCodexMeasure(args) {
  return withMeasureLock(args.env ?? process.env, () => measureCodex(args)) ?? { mode: 'measure', folded: 0, busy: true };
}

function measureCodex({ dir, root, sessionsDir = join(codexHome(), 'sessions'), env = process.env, now = Date.now() }) {
  let measured;
  try {
    measured = new Map(Object.entries(JSON.parse(readFileSync(storePath(dir, CODEX_MEASURED_FILE), 'utf8')) || {}));
  } catch {
    measured = new Map();
  }
  const ledgerKnows = ledgerSessions(env);
  let folded = 0;
  for (const { path, mtimeMs } of listRollouts(sessionsDir, { now })) {
    const meta = rolloutMeta(path);
    if (!meta || !belongsTo(meta.cwd, root)) continue;
    // Exact mtime: any newer write (even within the same second) is measured again.
    if ((Number(measured.get(meta.id)) || 0) >= mtimeMs || !ledgerKnows(meta.id)) continue;
    const usage = codexSessionUsage(path);
    // A failed read or a failed ledger append is not checkpointed, so the next
    // measure retries it; a parsed session with no prompts is.
    if (!usage) continue;
    if (usage.prompts > 0) {
      if (!recordOutcomes(meta.id, usage.segments, env, { measuredAt: mtimeMs })) continue;
      folded += 1;
    }
    measured.set(meta.id, mtimeMs);
  }
  try {
    mkdirSync(dir, { recursive: true });
    // Kept for as long as listRollouts can return the rollout, so an unchanged
    // session is never measured twice; older ones are never listed again.
    const kept = [...measured].filter(([, mtimeMs]) => now - Number(mtimeMs) <= SESSION_MAX_AGE_MS);
    writeAtomically(storePath(dir, CODEX_MEASURED_FILE), JSON.stringify(Object.fromEntries(kept)));
  } catch {
    // Unrecorded: the next measure costs these sessions again.
  }
  return { mode: 'measure', folded };
}

export function runCodexFold({ dir, root, sessionsDir = join(codexHome(), 'sessions'), env = process.env, home = codexHome(env), now = Date.now(), checkTracked }) {
  const settings = toolpruneSettings(env);
  const ledgerKnows = ledgerSessions(env);
  // Connected apps must remain available for future prompts, regardless of past use.
  settings.keep.add('apps');
  // In every mode: an auto fold that also adds capabilities to a tracked file is refused, and that must not leave the
  // apps override behind.
  repairLegacyApps(dir, root, { home, checkTracked });
  let store = loadStore(dir, CODEX_STORE_FILE);
  store.catalog = { tools: CODEX_CAPABILITIES.map((cap) => cap.id), probedAt: now, clientVersion: null };
  const folded = new Map(store.sessions.map((session) => [session.sessionId, session.endedAt || 0]));
  // Sessions whose outcome rows failed to append: retried on the next fold even
  // though the session itself is folded (its restorations already applied).
  const outcomesPending = new Set(Array.isArray(store.outcomesPending) ? store.outcomesPending : []);
  let foldedNow = 0;
  for (const { path, mtimeMs } of listRollouts(sessionsDir, { now })) {
    const meta = rolloutMeta(path);
    if (!meta || !belongsTo(meta.cwd, root)) continue;
    // Exact: endedAt is at least the rollout's mtime, so any later write -- a
    // final token_count within the same second -- is folded again.
    const current = folded.has(meta.id) && folded.get(meta.id) >= mtimeMs;
    if (current && !outcomesPending.has(meta.id)) continue;
    const usage = codexSessionUsage(path, { mentionCandidates: store.applied });
    if (!usage || usage.prompts === 0) continue;
    if (!current) {
      // Used while switched off means the switch did not hold or the person
      // turned it back on: either way it is wanted, so it is given back.
      const absent = usage.used.filter((id) => store.applied.includes(id));
      store = foldSession(store, { ...usage, sessionId: meta.id, absent, lastAt: Math.max(usage.lastAt, mtimeMs) }, { now });
      foldedNow += 1;
    }
    // What each prompt cost, for the task-classification report.
    if (!ledgerKnows(meta.id) || recordOutcomes(meta.id, usage.segments, env, { measuredAt: mtimeMs })) outcomesPending.delete(meta.id);
    else outcomesPending.add(meta.id);
  }
  store.outcomesPending = [...outcomesPending];
  if (settings.mode === 'off') {
    saveStore(dir, store, CODEX_STORE_FILE);
    return { mode: 'off', folded: foldedNow };
  }
  const wanted = candidates(store, settings).map((item) => item.name);
  const restored = new Set(store.restored);
  const target = wanted.filter((id) => !restored.has(id));
  store.pending = target.filter((id) => !store.applied.includes(id));
  store.blocked = null;
  // Always reconciled against the file, not the remembered list: a block the
  // person deleted by hand, or a [features] table they added since, is seen.
  if (settings.mode === 'auto') {
    // If the ledger is missing, repair the retired override without resetting
    // the other capabilities currently managed on disk.
    const retain = (owned) => owned.filter((id) => !settings.keep.has(id) && !restored.has(id));
    const result = writeCodexConfig(root, store.sessions.length ? target : retain, { home, checkTracked });
    if (result.ok) {
      store.applied = result.owned;
      store.pending = target.filter((id) => !store.applied.includes(id));
      store.blocked = result.reason || null;
      if (result.added.length || result.removed.length) {
        store.lastApplyAt = now;
        store.lastChange = { at: now, added: result.added, removed: result.removed };
      }
    } else {
      store.blocked = result.reason;
    }
  }
  saveStore(dir, store, CODEX_STORE_FILE);
  return { mode: settings.mode, folded: foldedNow, applied: store.applied, pending: store.pending, restored: store.restored, blocked: store.blocked };
}

/** Give capabilities back by hand (`ids` empty = all). Never pruned again. */
export function restoreCodex({ dir, root, ids = [], home = codexHome() }) {
  const store = loadStore(dir, CODEX_STORE_FILE);
  const retain = (owned) => ids.length ? owned.filter((id) => !ids.includes(id)) : [];
  const result = writeCodexConfig(root, retain, { home, explicitRestore: true, restoreIds: ids });
  if (!result.ok) return result;
  const giveBack = [...new Set([...result.removed, ...(result.cleared || []), ...store.applied.filter((id) => !ids.length || ids.includes(id))])];
  store.applied = result.owned;
  store.restored = [...new Set([...store.restored, ...giveBack, ...ids])];
  store.pending = store.pending.filter((id) => !store.restored.includes(id));
  saveStore(dir, store, CODEX_STORE_FILE);
  return { ok: true, restored: giveBack };
}

export function takeCodexNotice(dir, options = {}) {
  return takeNotice(dir, {
    ...options,
    file: CODEX_STORE_FILE,
    what: 'Codex capability',
    undo: 'token-optimizer-learned toolprune restore --codex',
  });
}

/** Called at a Codex SessionStart: folds in a detached process, returns at once. */
export function scheduleCodexFold({ dir, root, env = process.env }) {
  if (env.TOKEN_OPTIMIZER_SIDECALL || !dir || !root) return false;
  let measureOnly = false;
  if (toolpruneSettings(env).mode === 'off') {
    try {
      repairLegacyApps(dir, root, { home: codexHome(env) });
    } catch {
      // An unavailable local store must not prevent the session from starting.
    }
    // Pruning is off, but classified prompts still need their costs: a
    // measure-only fold, as Claude Code's SessionStart schedules (toolprune.mjs).
    if (!existsSync(ledgerPath(env))) return false;
    measureOnly = true;
  }
  try {
    const child = spawn(process.execPath, [fileURLToPath(import.meta.url), '--fold', dir, root, measureOnly ? 'measure' : ''], {
      cwd: tmpdir(),
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
      env: { ...env },
    });
    child.unref();
    return true;
  } catch {
    return false;
  }
}

if (process.argv[2] === '--fold' && process.argv[1] && fileURLToPath(import.meta.url) === resolvePath(process.argv[1])) {
  try {
    if (process.argv[5] === 'measure') runCodexMeasure({ dir: process.argv[3], root: process.argv[4] });
    else runCodexFold({ dir: process.argv[3], root: process.argv[4] });
  } catch {
    // The next session start retries.
  }
}
