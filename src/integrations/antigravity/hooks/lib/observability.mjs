// GENERATED FILE -- do not edit.
// Source of truth: src/hooks-core/observability.mjs. Regenerate with `npm run sync:hooks`.
/**
 * Privacy-safe, cross-client lifecycle diagnostics.
 *
 * Hook processes are intentionally fail-open, but fail-open must not mean
 * fail-silent. Every client writes the same bounded JSONL schema so failures
 * can be correlated without storing prompts, commands, tool output, or file
 * contents.
 */

import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmdirSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const HOOK_LOG_SCHEMA_VERSION = 2;
const DEFAULT_MAX_BYTES = 5 * 1024 * 1024;
const DEFAULT_RETENTION_DAYS = 14;
const DEFAULT_MAX_FILES = 40;
const DEFAULT_DEADLINE_MS = 4200;
const MAX_ERROR_CHARS = 4000;
const MAX_DIMENSION_CHARS = 160;
let activeInvocation = null;

/**
 * Manifests that carry this package's version, nearest first.
 *
 * WHY THIS IS RESOLVED RATHER THAN COMPILED IN. The generators used to write the
 * version into all 48 generated files, which made "generated output == committed
 * file" an invariant that cannot survive a release: release-please bumps
 * package.json without regenerating, so the release commit is born drifted and
 * `publish-npm` -- which checks out the tag -- fails its drift gate. It has cost
 * this project three releases (v5.4.0, v5.4.1, v5.7.1: all tagged, none on npm).
 *
 * The stamp is now applied at publish time only, so an npm install still reports
 * an exact version from the env. Everything else resolves here instead of
 * reporting a stale literal -- a lagging version is not a version, it is a wrong
 * one, and this file exists to make failures correlatable.
 *
 * Inside the tarball the walk finds the package's own package.json; a plugin
 * installed from the marketplace finds .claude-plugin/plugin.json, which
 * release-please keeps correct. A bare copy into a client hook directory finds
 * nothing and says 'unknown', which is what this reported before the stamp
 * existed and is honest.
 */
const VERSION_MANIFESTS = [
  ['package.json'],
  ['.claude-plugin', 'plugin.json'],
  ['.codex-plugin', 'plugin.json'],
];

/**
 * The names that prove a manifest is OURS.
 *
 * FOUND IN REVIEW. Without this the walk reports the version of whatever
 * package.json happens to sit above the hook, so a copy of these hooks
 * vendored into someone else's repository would report that repository's
 * version as the optimizer's -- a wrong version, which is the exact failure
 * this file was changed to avoid. `npm_package_version` is ambient for the same
 * reason: it belongs to whichever npm script is running, not necessarily to us.
 */
const PACKAGE_NAME = '@ooples/token-optimizer-mcp';
const PLUGIN_NAME = 'token-optimizer';
const OWNED_MANIFEST_NAMES = new Set([PACKAGE_NAME, PLUGIN_NAME]);
/**
 * Directories examined, starting with this file's own. The deepest copy is
 * src/integrations/cline/hooks/token-optimizer/lib/, seven directories from the
 * package root; at six, moving the tree under src/ left every Cline and Copilot
 * hook reporting 'unknown'. The owner-name check above is what makes a generous
 * bound safe.
 */
const MAX_MANIFEST_DEPTH = 7;

let cachedManifestVersion;

function versionFromNearestManifest() {
  if (cachedManifestVersion !== undefined) return cachedManifestVersion;
  cachedManifestVersion = '';
  try {
    let dir = dirname(fileURLToPath(import.meta.url));
    for (let depth = 0; depth < MAX_MANIFEST_DEPTH; depth++) {
      for (const parts of VERSION_MANIFESTS) {
        const candidate = join(dir, ...parts);
        if (!existsSync(candidate)) continue;
        const { name, version } = JSON.parse(readFileSync(candidate, 'utf8'));
        if (!OWNED_MANIFEST_NAMES.has(name)) continue;
        if (typeof version === 'string' && version) {
          cachedManifestVersion = version;
          return cachedManifestVersion;
        }
      }
      const parent = dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
  } catch {
    // Diagnostics must never be the reason a hook fails.
  }
  return cachedManifestVersion;
}

/**
 * The version this process reports. Env first so the publish-time stamp and any
 * host that sets it still win; only the filesystem walk is cached, so the env
 * stays authoritative for the life of the process.
 */
export function serviceVersion() {
  return (
    process.env.TOKEN_OPTIMIZER_VERSION ||
    (process.env.npm_package_name === PACKAGE_NAME
      ? process.env.npm_package_version
      : '') ||
    versionFromNearestManifest() ||
    'unknown'
  );
}

function positiveInteger(name, fallback) {
  const value = Number(process.env[name]);
  return Number.isInteger(value) && value > 0 ? value : fallback;
}

export function hookLogDirectory() {
  if (process.env.TOKEN_OPTIMIZER_LOG_DIR)
    return process.env.TOKEN_OPTIMIZER_LOG_DIR;
  const stateRoot =
    process.env.TOKEN_OPTIMIZER_STATE_DIR ||
    join(homedir(), '.token-optimizer');
  return join(stateRoot, 'logs');
}

function hash(value, length = 16) {
  if (!value) return null;
  return createHash('sha256')
    .update(String(value))
    .digest('hex')
    .slice(0, length);
}

function sanitize(text) {
  if (text === undefined || text === null) return null;
  let value = String(text);
  const home = homedir().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  if (home) value = value.replace(new RegExp(home, 'gi'), '<home>');
  value = value
    .replace(
      /\b(?:sk-[A-Za-z0-9_-]{12,}|gh[opusr]_[A-Za-z0-9]{12,})\b/g,
      '[REDACTED]'
    )
    .replace(/\b(Bearer\s+)[A-Za-z0-9._~+/=-]{12,}/gi, '$1[REDACTED]')
    .replace(
      /\b(password|secret|token|api[_-]?key)\s*[:=]\s*[^\s,;]+/gi,
      '$1=[REDACTED]'
    );
  return value.slice(0, MAX_ERROR_CHARS);
}

/**
 * The only way an exception is allowed into this log.
 *
 * Exported because callers outside this module have exceptions to record too,
 * and the alternative they reach for is `error.message` -- which on a
 * filesystem failure is a sentence with the user's home directory in it. Every
 * field here goes through `sanitize` first.
 */
export function errorFields(error) {
  if (!error) return null;
  return {
    type: sanitize(error.name || error.constructor?.name || 'Error'),
    message: sanitize(error.message || error),
    stack: sanitize(error.stack),
  };
}

function dimension(value) {
  const sanitized = sanitize(value);
  return sanitized === null ? null : sanitized.slice(0, MAX_DIMENSION_CHARS);
}

function severity(level) {
  if (level === 'error') return { severityText: 'ERROR', severityNumber: 17 };
  if (level === 'warn') return { severityText: 'WARN', severityNumber: 13 };
  return { severityText: 'INFO', severityNumber: 9 };
}

function activeLogPath(now = new Date()) {
  const date = now.toISOString().slice(0, 10);
  return join(hookLogDirectory(), `hook-events-${date}.jsonl`);
}

/** Rotation takes milliseconds: a lock this old belongs to a dead process. */
const ROTATE_LOCK_STALE_MS = 60_000;

function rotateIfNeeded(path, now = new Date()) {
  try {
    if (!existsSync(path)) return;
    const maxBytes = positiveInteger(
      'TOKEN_OPTIMIZER_LOG_MAX_BYTES',
      DEFAULT_MAX_BYTES
    );
    if (statSync(path).size < maxBytes) return;

    const lock = join(hookLogDirectory(), '.rotate.lock');
    try {
      mkdirSync(lock);
    } catch {
      // A hook killed while it held the lock left it behind, and no log of any
      // later day was ever rotated again. Cleared once stale.
      try {
        if (now.getTime() - statSync(lock).mtimeMs > ROTATE_LOCK_STALE_MS)
          rmdirSync(lock);
      } catch {
        // Released meanwhile.
      }
      return;
    }
    try {
      if (existsSync(path) && statSync(path).size >= maxBytes) {
        // Multiple hook processes (or several writes in one millisecond) must
        // never select the same rotation target and overwrite an earlier file.
        const rotated = path.replace(
          /\.jsonl$/,
          `-${Date.now()}-${process.pid}-${randomUUID()}.jsonl`
        );
        renameSync(path, rotated);
      }
    } finally {
      // Non-recursive removal of the one fixed-name lock directory only.
      try {
        rmdirSync(lock);
      } catch {
        /* best effort */
      }
    }
  } catch {
    // Diagnostics must never become the reason a lifecycle hook fails.
  }
}

function pruneIfDue(now = new Date()) {
  try {
    const dir = hookLogDirectory();
    const marker = join(dir, '.last-prune');
    if (
      existsSync(marker) &&
      now.getTime() - statSync(marker).mtimeMs < 60 * 60 * 1000
    )
      return;
    writeFileSync(marker, now.toISOString(), { flag: 'w' });

    const retentionMs =
      positiveInteger(
        'TOKEN_OPTIMIZER_LOG_RETENTION_DAYS',
        DEFAULT_RETENTION_DAYS
      ) *
      24 *
      60 *
      60 *
      1000;
    const maxFiles = positiveInteger(
      'TOKEN_OPTIMIZER_LOG_MAX_FILES',
      DEFAULT_MAX_FILES
    );
    const files = readdirSync(dir)
      .filter((name) => /^hook-events-.*\.jsonl$/.test(name))
      .map((name) => {
        const path = join(dir, name);
        return { path, mtimeMs: statSync(path).mtimeMs };
      })
      .sort((a, b) => b.mtimeMs - a.mtimeMs);
    for (let i = 0; i < files.length; i++) {
      if (i >= maxFiles || now.getTime() - files[i].mtimeMs > retentionMs)
        unlinkSync(files[i].path);
    }
  } catch {
    // Retention is best effort and cannot affect the host tool call.
  }
}

export function writeHookEvent(event) {
  try {
    const now = new Date();
    const dir = hookLogDirectory();
    mkdirSync(dir, { recursive: true });
    const path = activeLogPath(now);
    rotateIfNeeded(path, now);
    const record = {
      schemaVersion: HOOK_LOG_SCHEMA_VERSION,
      timestamp: now.toISOString(),
      service: 'token-optimizer',
      serviceVersion: serviceVersion(),
      ...severity(event.level),
      body: event.event || 'hook.event',
      ...event,
    };
    record.resource = {
      'service.name': record.service,
      'service.version': record.serviceVersion,
      'host.arch': process.arch,
      'os.type': process.platform,
      'process.runtime.name': 'node',
      'process.runtime.version': process.version,
    };
    appendFileSync(path, `${JSON.stringify(record)}\n`, { encoding: 'utf8' });
    pruneIfDue(now);
    return path;
  } catch {
    return null;
  }
}

/**
 * WHERE A HOOK'S TIME WENT: milliseconds from the entry's start to each named
 * point. hook.completed carried one total, so when hooks on one machine ran
 * for minutes for weeks (2026-10) nothing could say which part was slow. The
 * runtime switch marks `resolved` through the same global
 * before this module is loaded.
 */
export function markHookPhase(name, now = Date.now()) {
  const origin = globalThis.__tokenOptimizerHookStartedAt;
  if (!Number.isFinite(origin)) return;
  (globalThis.__tokenOptimizerPhases ??= {})[name] = Math.max(0, now - origin);
}

/**
 * Marks the end of one step between reading the payload and answering. The
 * step lasted since the previous mark (hook-latency.mjs `slowestStep`).
 */
export function markHookStep(name) {
  markHookPhase(`step:${name}`);
}

export function beginHookInvocation(client, event, options = {}) {
  const started = Date.now();
  // An entry without the runtime switch starts its clock here.
  globalThis.__tokenOptimizerHookStartedAt ??= started;
  markHookPhase('begun', started);
  const invocationId = randomUUID();
  let ended = false;
  let outcome = 'success';
  let reason = 'completed';
  let error = null;
  const dimensions = {
    sessionIdHash: null,
    turnIdHash: null,
    toolUseIdHash: null,
    toolName: null,
    rawToolName: null,
    codeModeEnvelope: false,
    clientVersion: null,
    model: null,
    cwdHash: null,
    payloadBytes: null,
    outputBytes: 0,
    outputShape: [],
    inputStatus: 'pending',
  };
  const spanId = hash(invocationId, 16);
  let traceId = hash(invocationId, 32);

  // Write the start before reading stdin or importing project state. If the
  // host kills the process, Node aborts, or a native call terminates without a
  // JavaScript exception, diagnostics can now reconcile this record with the
  // missing completion instead of reporting a false success rate.
  writeHookEvent({
    level: 'info',
    event: 'hook.started',
    invocationId,
    traceId,
    spanId,
    client,
    hookEvent: event,
    processId: process.pid,
  });

  let deadline;
  const finish = (
    nextOutcome = outcome,
    nextReason = reason,
    nextError = error
  ) => {
    if (ended) return;
    ended = true;
    if (deadline) clearTimeout(deadline);
    process.removeListener('exit', onExit);
    process.removeListener('uncaughtException', onUncaughtException);
    process.removeListener('unhandledRejection', onUnhandledRejection);
    markHookPhase('completed');
    writeHookEvent({
      level:
        nextOutcome === 'failure' || nextOutcome === 'timeout'
          ? 'error'
          : 'info',
      event: 'hook.completed',
      outcome: nextOutcome,
      reason: nextReason,
      durationMs: Date.now() - started,
      invocationId,
      traceId,
      spanId,
      client,
      hookEvent: event,
      processId: process.pid,
      ...dimensions,
      phasesMs: { ...(globalThis.__tokenOptimizerPhases ?? {}) },
      error: errorFields(nextError),
    });
  };
  const onExit = () => finish();
  const onUncaughtException = (nextError) => {
    finish('failure', 'uncaught_exception', nextError);
    process.exit(0);
  };
  const onUnhandledRejection = (nextError) => {
    finish('failure', 'unhandled_rejection', nextError);
    process.exit(0);
  };
  process.once('exit', onExit);
  process.once('uncaughtException', onUncaughtException);
  process.once('unhandledRejection', onUnhandledRejection);

  deadline = setTimeout(
    () => {
      outcome = 'timeout';
      reason = 'internal_deadline_exceeded';
      finish(outcome, reason);
      // Beat the host's five-second timeout and fail open deterministically.
      process.exit(0);
    },
    // Measured from when the entry point started, not from here: the runtime
    // resolver (runtime-switch.mjs) runs first, and its time is part of the
    // same host budget.
    Math.max(
      0,
      (options.deadlineMs ??
        positiveInteger(
          'TOKEN_OPTIMIZER_HOOK_DEADLINE_MS',
          DEFAULT_DEADLINE_MS
        )) -
        (Number.isFinite(globalThis.__tokenOptimizerHookStartedAt)
          ? Math.max(0, Date.now() - globalThis.__tokenOptimizerHookStartedAt)
          : 0)
    )
  );
  deadline.unref();

  const invocation = {
    invocationId,
    bind(raw = {}, payload = null, payloadBytes = null) {
      const sessionId =
        raw.session_id ?? raw.sessionId ?? raw.conversation_id ?? null;
      dimensions.sessionIdHash = hash(sessionId);
      dimensions.turnIdHash = hash(raw.turn_id ?? raw.turnId ?? null);
      dimensions.toolUseIdHash = hash(raw.tool_use_id ?? raw.toolUseId ?? null);
      dimensions.toolName =
        payload?.tool_name ?? raw.tool_name ?? raw.toolName ?? null;
      dimensions.rawToolName = dimension(
        raw.tool_name ?? raw.toolName ?? raw.tool ?? null
      );
      dimensions.codeModeEnvelope =
        payload?.tool_input?.code_mode_envelope === true;
      dimensions.clientVersion = dimension(
        raw.client_version ?? raw.clientVersion ?? null
      );
      dimensions.model = dimension(
        raw.model ?? raw.model_name ?? raw.modelName ?? null
      );
      dimensions.cwdHash = hash(
        raw.cwd ?? raw.working_directory ?? process.cwd()
      );
      dimensions.payloadBytes = payloadBytes;
      dimensions.inputStatus = 'ok';
      markHookPhase('input');
      if (sessionId) traceId = hash(sessionId, 32);
    },
    noteInput(status, payloadBytes = null) {
      markHookPhase('input');
      dimensions.inputStatus = status;
      dimensions.payloadBytes = payloadBytes;
      if (status === 'timeout') {
        outcome = 'timeout';
        reason = 'stdin_timeout';
      } else if (status !== 'ok') {
        outcome = 'skipped';
        reason = status;
      }
    },
    skip(nextReason) {
      outcome = 'skipped';
      reason = nextReason;
    },
    noteOutput(output, outputBytes = null) {
      markHookPhase('output');
      dimensions.outputBytes =
        outputBytes ?? Buffer.byteLength(JSON.stringify(output), 'utf8');
      if (!output || typeof output !== 'object' || Array.isArray(output)) {
        dimensions.outputShape = [];
        return;
      }
      const shape = Object.keys(output).sort();
      const hookSpecific = output.hookSpecificOutput;
      if (
        hookSpecific &&
        typeof hookSpecific === 'object' &&
        !Array.isArray(hookSpecific)
      ) {
        for (const key of Object.keys(hookSpecific).sort())
          shape.push(`hookSpecificOutput.${key}`);
      }
      dimensions.outputShape = shape;
    },
    fail(nextError, nextReason = 'unhandled_exception') {
      outcome = 'failure';
      reason = nextReason;
      error = nextError;
      finish(outcome, reason, error);
    },
    block(nextReason = 'policy_denied') {
      outcome = 'blocked';
      reason = nextReason;
      finish(outcome, reason);
    },
    succeed(nextReason = 'completed') {
      outcome = 'success';
      reason = nextReason;
      finish(outcome, reason);
    },
  };
  activeInvocation = invocation;
  return invocation;
}

/** Records response metadata without retaining response content. */
export function noteHookOutput(output, outputBytes = null) {
  activeInvocation?.noteOutput(output, outputBytes);
}

export function recordHookBootstrapFailure(client, event, error) {
  writeHookEvent({
    level: 'error',
    event: 'hook.completed',
    outcome: 'failure',
    reason: 'bootstrap_import_failure',
    durationMs: 0,
    invocationId: randomUUID(),
    client,
    hookEvent: event,
    processId: process.pid,
    error: errorFields(error),
  });
}

export function readHookEvents({
  limit = 200,
  sinceMs = 24 * 60 * 60 * 1000,
  includeLifecycle = false,
} = {}) {
  try {
    const dir = hookLogDirectory();
    if (!existsSync(dir)) return [];
    const cutoff = Date.now() - Math.max(0, sinceMs);
    const files = readdirSync(dir)
      .filter((name) => /^hook-events-.*\.jsonl$/.test(name))
      .map((name) => join(dir, name))
      .sort()
      .reverse();
    const events = [];
    for (const file of files) {
      const lines = readFileSync(file, 'utf8')
        .split(/\r?\n/)
        .filter(Boolean)
        .reverse();
      for (const line of lines) {
        try {
          const event = JSON.parse(line);
          if (Date.parse(event.timestamp) < cutoff) continue;
          if (!includeLifecycle && event.event === 'hook.started') continue;
          events.push(event);
          if (events.length >= limit) return events;
        } catch {
          // A partially written final line must not hide the rest of the log.
        }
      }
    }
    return events;
  } catch {
    return [];
  }
}

export function hookHealthSummary(options = {}) {
  const sinceMs = options.sinceMs ?? 24 * 60 * 60 * 1000;
  const events = readHookEvents({
    limit: options.limit || 10000,
    sinceMs,
    includeLifecycle: true,
  });
  const starts = events.filter((event) => event.event === 'hook.started');
  const completed = events.filter(
    (event) => event.event === 'hook.completed' || !event.event
  );
  const completedIds = new Set(
    completed.map((event) => event.invocationId).filter(Boolean)
  );
  const abandoned = starts
    .filter(
      (event) =>
        event.invocationId &&
        !completedIds.has(event.invocationId) &&
        Date.now() - Date.parse(event.timestamp) > 10_000
    )
    .map((event) => ({
      ...event,
      event: 'hook.completed',
      outcome: 'failure',
      reason: 'process_terminated_before_completion',
      durationMs: null,
    }));
  const runs = [...completed, ...abandoned];
  const durations = runs
    .map((event) => Number(event.durationMs))
    .filter(Number.isFinite)
    .sort((a, b) => a - b);
  const failures = runs.filter((event) => event.outcome === 'failure');
  const timeouts = runs.filter((event) => event.outcome === 'timeout');
  const skipped = runs.filter((event) => event.outcome === 'skipped');
  const blocked = runs.filter((event) => event.outcome === 'blocked');
  const successes = runs.filter((event) => event.outcome === 'success');
  const actions = runs.filter(
    (event) => event.hookEvent === 'pre-tool' && event.toolName
  );
  const byTool = {};
  for (const event of actions) {
    const name = String(event.toolName || 'Unknown action');
    byTool[name] = (byTool[name] || 0) + 1;
  }
  const byClient = {};
  for (const event of runs) {
    const key = event.client || 'unknown';
    const current = byClient[key] || {
      total: 0,
      failures: 0,
      timeouts: 0,
      skipped: 0,
      blocked: 0,
      hookEvents: [],
    };
    current.total++;
    if (event.outcome === 'failure') current.failures++;
    if (event.outcome === 'timeout') current.timeouts++;
    if (event.outcome === 'skipped') current.skipped++;
    if (event.outcome === 'blocked') current.blocked++;
    if (event.hookEvent && !current.hookEvents.includes(event.hookEvent))
      current.hookEvents.push(event.hookEvent);
    byClient[key] = current;
  }
  for (const current of Object.values(byClient)) current.hookEvents.sort();
  const percentile = (p) =>
    durations.length
      ? durations[
          Math.min(durations.length - 1, Math.floor(durations.length * p))
        ]
      : null;
  const summary = {
    schemaVersion: HOOK_LOG_SCHEMA_VERSION,
    available: runs.length > 0,
    windowHours: sinceMs / 3_600_000,
    total: runs.length,
    failures: failures.length,
    timeouts: timeouts.length,
    skipped: skipped.length,
    blocked: blocked.length,
    abandoned: abandoned.length,
    successes: successes.length,
    actions: actions.length,
    byTool,
    // A skipped or policy-blocked hook completed its protocol successfully.
    // Runtime health answers whether the hook process worked, not whether the
    // optimizer chose to allow the host operation.
    successRate: runs.length
      ? (successes.length + skipped.length + blocked.length) / runs.length
      : null,
    // A handoff to a project's own copy of the hooks is an intended skip: it
    // stays counted, but does not mark the window degraded.
    healthStatus:
      failures.length || timeouts.length
        ? 'failing'
        : skipped.some((event) => event.reason !== 'shadowed_by_project')
          ? 'degraded'
          : runs.length
            ? 'healthy'
            : 'unavailable',
    p50DurationMs: percentile(0.5),
    p95DurationMs: percentile(0.95),
    byClient,
    recentFailures: [...failures, ...timeouts]
      .sort((a, b) => Date.parse(b.timestamp) - Date.parse(a.timestamp))
      .slice(0, 20),
  };
  // Absolute paths are useful to a local doctor, but they do not belong in a
  // diagnostics export that may be attached to a public issue.
  if (options.includeLogDirectory === true)
    summary.logDirectory = hookLogDirectory();
  return summary;
}
