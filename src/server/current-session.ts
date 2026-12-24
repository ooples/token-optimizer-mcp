/**
 * Which session "this session" is, and what it did, for the session tools.
 *
 * THE POINTER FILE HAS NO WRITER ANY MORE. `current-session.txt` and the
 * `operations-<id>.csv` logs beside it came from the PowerShell hooks, which
 * this package no longer ships. What is left on an upgraded machine is whatever
 * the last write left behind -- measured: a 0-byte file three months old, which
 * three tools parsed as JSON and reported as "Unexpected end of JSON input".
 * No client other than Claude Code ever had the file at all.
 *
 * So the pointer is read as what it is, optional and possibly damaged, and the
 * session is otherwise taken from the activity log that the shared hooks of
 * every hook-capable client write today.
 */
import fs from 'fs';
import path from 'path';
import { fileURLToPath, pathToFileURL } from 'url';
import { isValidSessionId } from '../utils/session-id.js';
import {
  parseSessionLog,
  resolveSessionLogPath,
  type Operation,
} from './session-log-parser.js';

const here = path.dirname(fileURLToPath(import.meta.url));

export interface SessionPointer {
  sessionId: string | null;
  /** Why there is none, in words for the person who asked; null when there is one. */
  problem: string | null;
}

/** Reads the legacy pointer. Never throws: every damaged form is an answer. */
export function readSessionPointer(hooksDataPath: string): SessionPointer {
  const none = (problem: string): SessionPointer => ({
    sessionId: null,
    problem,
  });
  let text: string;
  try {
    // One tiny file, read by a synchronous dashboard route as well.
    const pointer = path.join(hooksDataPath, 'current-session.txt');
    // eslint-disable-next-line n/no-sync -- see above
    text = fs
      .readFileSync(pointer, 'utf-8')
      .replace(/^\uFEFF/, '')
      .trim();
  } catch {
    return none('there is no current-session.txt');
  }
  if (!text) return none('current-session.txt is empty');
  let id: unknown;
  try {
    id = (JSON.parse(text) as { sessionId?: unknown } | null)?.sessionId;
  } catch {
    return none('current-session.txt is damaged (not complete JSON)');
  }
  return isValidSessionId(id)
    ? { sessionId: id, problem: null }
    : none('current-session.txt names no valid session');
}

interface MetricRow {
  kind?: string;
  sessionId?: unknown;
  anchor?: unknown;
  bytes?: unknown;
  at?: unknown;
}

/** Bytes per token, used only to apply a caller's size threshold; never reported as a saving. */
const BYTES_PER_TOKEN = 4;

/** The session id the doctor gives its synthetic hook calls (doctor.mjs probeEnforcement). */
const DOCTOR_PROBE = /^doctor-\d+-[0-9a-f]{8}$/;

/**
 * The file reads the shared hooks recorded for a session in this project, or
 * for the newest session when none is named.
 */
export async function hookSessionActivity(
  cwd: string,
  sessionId?: string
): Promise<{ sessionId: string; operations: Operation[] } | null> {
  try {
    const core = (name: string): string =>
      pathToFileURL(path.join(here, '..', '..', 'src', 'hooks-core', name))
        .href;
    const [wiki, metrics] = await Promise.all([
      import(core('wiki.mjs')),
      import(core('metrics.mjs')),
    ]);
    const root = wiki.projectRootFor(path.join(cwd, '__session__'), cwd);
    const rows = (metrics.readMetrics(wiki.wikiDir(root)) as MetricRow[])
      .filter(
        (row) =>
          row.kind === 'read' &&
          isValidSessionId(row.sessionId) &&
          !DOCTOR_PROBE.test(String(row.sessionId))
      )
      .sort((a, b) => Number(a.at) - Number(b.at));
    const id = sessionId ?? (rows[rows.length - 1]?.sessionId as string);
    const mine = rows.filter((row) => row.sessionId === id);
    if (!mine.length) return null;
    return {
      sessionId: id,
      operations: mine.map((row) => ({
        timestamp: new Date(Number(row.at) || 0).toISOString(),
        toolName: 'Read',
        tokens: Math.ceil((Number(row.bytes) || 0) / BYTES_PER_TOKEN),
        metadata: String(row.anchor ?? ''),
      })),
    };
  } catch {
    // Activity is evidence, not a dependency.
    return null;
  }
}

export interface SessionToOptimize {
  sessionId: string | null;
  operations: Operation[];
  source: 'session-log' | 'hook-activity' | 'none';
  /** What was missing or skipped, in plain words. Empty when nothing was. */
  notes: string[];
}

/** The session to work on and its operations. A missing log is a note, not an error. */
export async function sessionToOptimize({
  sessionId,
  hooksDataPath,
  cwd,
}: {
  sessionId?: string;
  hooksDataPath: string;
  cwd: string;
}): Promise<SessionToOptimize> {
  if (sessionId !== undefined && !isValidSessionId(sessionId))
    throw new Error('Invalid sessionId format.');

  const notes: string[] = [];
  let logSession: string | null = sessionId ?? null;
  if (!logSession) {
    const pointer = readSessionPointer(hooksDataPath);
    // THE LIVE LOG FIRST. The pointer was never cleared, so where both exist
    // the pointer names a session of an older version.
    const live = await hookSessionActivity(cwd);
    if (live) return { ...live, source: 'hook-activity', notes };
    logSession = pointer.sessionId;
    if (pointer.problem) notes.push(pointer.problem);
  }

  const logFile = logSession
    ? resolveSessionLogPath(hooksDataPath, logSession)
    : null;
  if (logSession && logFile) {
    // SECURITY: the log must really sit inside the hooks data directory.
    const relative = path.relative(
      await fs.promises.realpath(hooksDataPath),
      await fs.promises.realpath(logFile)
    );
    if (relative.startsWith('..') || path.isAbsolute(relative))
      throw new Error(
        'Resolved session log path escapes hooks data directory.'
      );
    const { operations, damagedLines } = await parseSessionLog(logFile);
    if (damagedLines)
      notes.push(
        `${damagedLines} damaged line(s) in the session log were skipped`
      );
    return {
      sessionId: logSession,
      operations,
      source: 'session-log',
      notes,
    };
  }

  if (sessionId) {
    const named = await hookSessionActivity(cwd, sessionId);
    if (named) return { ...named, source: 'hook-activity', notes };
  }
  notes.push(
    logSession
      ? `no log or hook activity is recorded for session ${logSession} in this project`
      : 'the hooks have recorded no file reads in this project yet, so there is nothing to optimize'
  );
  return { sessionId: logSession, operations: [], source: 'none', notes };
}
