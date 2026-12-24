// GENERATED FILE -- do not edit.
// Source of truth: src/hooks-core/compaction-ledger.mjs. Regenerate with `npm run sync:hooks`.
/**
 * What the hooks took out of tool results, measured, machine-wide.
 *
 * WHY THIS EXISTS. "Verified saved" counts MCP replies, whose text before and
 * after the server holds. A hook that replaces a tool's output left only a
 * capture record with the size BEFORE, so a day in which hooks compacted
 * hundreds of outputs reported zero, with nothing to say why.
 *
 * BYTES OF TWO TEXTS THIS PROCESS HELD, AND NOTHING DERIVED FROM THEM. `before`
 * is the text the host handed the hook, `after` the text the hook handed back
 * in its place, notice included. They are not turned into tokens or money here:
 * that would need a tokenizer run per tool call, and a bytes-per-token guess is
 * an estimate, which this project does not print beside a measurement.
 *
 * Only a client whose post-tool hook can REPLACE a result writes rows
 * (docs/CLIENT_SUPPORT.md). Every client's report reads the same ledger.
 */
import { createHash } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { appendBounded, readBounded } from './bounded-log.mjs';

const MAX_BYTES = 4 * 1024 * 1024;

export const compactionLedgerPath = (env = process.env) =>
  join(env.TOKEN_OPTIMIZER_HOME || join(homedir(), '.token-optimizer'), 'compactions.jsonl');

/**
 * Every piece of text in a tool response, in order. Clients and tools disagree
 * on the field (stdout, stderr, content, file.content), and a compaction may
 * move text from one to another, so the whole response is measured.
 */
export function responseTexts(response) {
  if (typeof response === 'string') return [response];
  if (!response || typeof response !== 'object') return [];
  return Object.values(response).flatMap(responseTexts);
}

const digest = (texts) => createHash('sha256').update(texts.join('\u0000')).digest('hex').slice(0, 16);
const size = (texts) => texts.reduce((sum, text) => sum + Buffer.byteLength(text, 'utf8'), 0);

/** Records one replaced result. Returns the row, or null when nothing was saved or it could not be written. */
export function recordCompaction({ before, after, client, tool, sessionId = null, now = Date.now() }, env = process.env) {
  try {
    const was = responseTexts(before);
    const is = responseTexts(after);
    const row = {
      at: now,
      sessionId,
      client,
      tool,
      before: size(was),
      after: size(is),
      beforeSha: digest(was),
      afterSha: digest(is),
    };
    if (row.beforeSha === row.afterSha) return null;
    const path = compactionLedgerPath(env);
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    appendBounded(path, `${JSON.stringify(row)}\n`, { maxBytes: MAX_BYTES });
    return row;
  } catch {
    // Accounting must never cost the hook its answer.
    return null;
  }
}

/**
 * The ledger, summed over a scope.
 *
 * `recordedSince` is the oldest row held at all, so a report can say what
 * period it can speak for: rows older than the ledger's cap are gone, and
 * versions before this one wrote none.
 */
export function compactionTotals({ since = 0, until = Infinity, sessionId = null } = {}, env = process.env) {
  const totals = { outputs: 0, beforeBytes: 0, afterBytes: 0, savedBytes: 0, byClient: {}, recordedSince: null };
  const text = readBounded(compactionLedgerPath(env), 2 * MAX_BYTES)?.text ?? '';
  for (const line of text.split('\n')) {
    if (!line) continue;
    let row;
    try {
      row = JSON.parse(line);
    } catch {
      continue; // A line being written, or cut off by a crash.
    }
    if (!Number.isFinite(row?.at) || !Number.isFinite(row.before) || !Number.isFinite(row.after)) continue;
    totals.recordedSince = Math.min(totals.recordedSince ?? row.at, row.at);
    if (row.at < since || row.at > until || (sessionId && row.sessionId !== sessionId)) continue;
    totals.outputs += 1;
    totals.beforeBytes += row.before;
    totals.afterBytes += row.after;
    totals.byClient[row.client || 'unknown'] = (totals.byClient[row.client || 'unknown'] || 0) + 1;
  }
  totals.savedBytes = totals.beforeBytes - totals.afterBytes;
  return totals;
}
