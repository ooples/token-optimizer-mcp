/** Hook compaction is measured from the two real texts, per client, and says what it cannot know. */
import { afterEach, beforeEach, describe, expect, test } from '@jest/globals';
import { spawnSync } from 'node:child_process';
import { appendFileSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { compactionLedgerPath, compactionTotals, recordCompaction, responseTexts } from '../../src/hooks-core/compaction-ledger.mjs';

let root;
let env;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'compactions-'));
  env = { ...process.env, TOKEN_OPTIMIZER_HOME: join(root, 'home'), TOKEN_OPTIMIZER_STATE_DIR: join(root, 'state'), TOKEN_OPTIMIZER_LOG_DIR: join(root, 'logs') };
});
afterEach(() => rmSync(root, { recursive: true, force: true, maxRetries: 5 }));

const bytes = (response) => responseTexts(response).reduce((n, t) => n + Buffer.byteLength(t), 0);

test('the real post-tool hook records exactly what it was given and what it returned', () => {
  const tool_response = {
    stdout: Array.from({ length: 900 }, (_, i) => `step ${i} compiling module number ${i} é`).join('\n'),
    stderr: '',
  };
  const run = spawnSync(process.execPath, [join(process.cwd(), 'src', 'plugin', 'hooks', 'post-tool.mjs')], {
    input: JSON.stringify({ session_id: 's', cwd: root, hook_event_name: 'PostToolUse', tool_name: 'Bash', tool_use_id: 't', tool_input: { command: 'make all' }, tool_response }),
    env,
    encoding: 'utf8',
    windowsHide: true,
  });
  const returned = JSON.parse(run.stdout).hookSpecificOutput.updatedToolOutput;
  const [row] = readFileSync(compactionLedgerPath(env), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  expect(row).toMatchObject({ client: 'claude-code', tool: 'Bash', sessionId: 's', before: bytes(tool_response), after: bytes(returned) });
  expect(row.after).toBeLessThan(row.before);
}, 30_000);

describe('totals', () => {
  const add = (over) => recordCompaction({ before: 'x'.repeat(100), after: 'x'.repeat(40), client: 'claude-code', tool: 'Bash', sessionId: 'a', now: 1000, ...over }, env);

  test('are scoped by time and session, and skip a torn line', () => {
    add({});
    add({ sessionId: 'b', now: 2000, client: 'other' });
    appendFileSync(compactionLedgerPath(env), '{"at":3000,"before":');
    expect(compactionTotals({}, env)).toMatchObject({ outputs: 2, beforeBytes: 200, afterBytes: 80, savedBytes: 120, byClient: { 'claude-code': 1, other: 1 }, recordedSince: 1000 });
    expect(compactionTotals({ sessionId: 'b' }, env).outputs).toBe(1);
    expect(compactionTotals({ since: 1500 }, env).outputs).toBe(1);
  });

  test('an unchanged output is not a compaction, and no ledger is zero', () => {
    expect(add({ after: 'x'.repeat(100) })).toBeNull();
    expect(compactionTotals({}, env)).toMatchObject({ outputs: 0, savedBytes: 0, recordedSince: null });
  });
});
