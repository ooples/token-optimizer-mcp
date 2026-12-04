/**
 * Codex performs semantic harvesting itself.
 *
 * PostToolUse records completed mutations. Stop then continues the SAME active
 * model once with a concrete wiki_write prompt; stop_hook_active prevents a
 * continuation loop. No transcript is sent to a second model in this path.
 */

import { afterEach, beforeEach, describe, expect, test } from '@jest/globals';
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';

const ROOT = process.cwd();
const POST = join(ROOT, 'src', 'integrations', 'codex', 'hooks', 'post-tool.mjs');
const STOP = join(ROOT, 'src', 'integrations', 'codex', 'hooks', 'stop.mjs');

let workspace;
let env;

beforeEach(() => {
  workspace = mkdtempSync(join(tmpdir(), 'codex-semantic-harvest-'));
  env = {
    ...process.env,
    TOKEN_OPTIMIZER_MCP_CAPABILITIES: 'wiki_write',
    TOKEN_OPTIMIZER_NUDGE_AFTER: '2',
    // The default path is under test; a runner's own opt-in must not leak in.
    TOKEN_OPTIMIZER_HARVEST_TURN: '',
    TOKEN_OPTIMIZER_STATE_DIR: join(workspace, '.state'),
    TOKEN_OPTIMIZER_WIKI_DIR: join(workspace, '.wiki'),
    TOKEN_OPTIMIZER_SHARED_DIR: join(workspace, '.shared'),
  };
});

afterEach(() => rmSync(workspace, { recursive: true, force: true }));

function run(script, payload) {
  const result = spawnSync(process.execPath, [script], {
    cwd: workspace,
    env,
    input: JSON.stringify(payload),
    encoding: 'utf8',
  });
  expect(result.status).toBe(0);
  expect(result.stderr).toBe('');
  return result.stdout ? JSON.parse(result.stdout) : null;
}

function editPayload(sessionId, file) {
  return {
    hook_event_name: 'PostToolUse',
    session_id: sessionId,
    transcript_path: join(workspace, 'rollout.jsonl'),
    cwd: workspace,
    tool_name: 'apply_patch',
    tool_input: {
      command: `*** Begin Patch\n*** Update File: ${file}\n@@\n-old\n+new\n*** End Patch`,
    },
    // Codex documents tool_response as an opaque tool-specific value. It does
    // not guarantee a synthetic status field for a successful apply_patch.
    tool_response: { output: 'Done!' },
  };
}

describe('Codex semantic harvest lifecycle', () => {
  test('by default asks for no recording during the turn', () => {
    // #614's paid v2: turns whose model obeyed the in-turn ask cost 1.58x no
    // optimizer, the rest 1.01x. The held Stop nudge is the ask now.
    const file = join(workspace, 'quiet.ts');
    writeFileSync(file, 'export const quiet = 1;\n');
    env.TOKEN_OPTIMIZER_NUDGE_AFTER = '1';
    for (let i = 0; i < 3; i += 1) {
      const output = run(POST, editPayload('semantic-quiet', file));
      const context = String(output?.hookSpecificOutput?.additionalContext ?? '');
      expect(context).not.toContain('Record what you work out');
      expect(context).not.toContain('wiki_write');
    }
    // The edits were seen and counted; only the ask is withheld, and it is
    // still held for the next turn by Stop.
    const saved = readdirSync(env.TOKEN_OPTIMIZER_STATE_DIR)
      .filter((name) => name.startsWith('semantic-quiet') && name.endsWith('.json'))
      .map((name) => JSON.parse(readFileSync(join(env.TOKEN_OPTIMIZER_STATE_DIR, name), 'utf8')));
    expect(saved.map((state) => state.edits)).toEqual([3]);
    expect(saved[0].recordingGuided).toBe(false);
    expect(saved[0].recordingNudged).toBe(false);
  });

  test('tracks completed edits and nudges with their actual file names', () => {
    env.TOKEN_OPTIMIZER_HARVEST_TURN = '1';
    const first = join(workspace, 'first.ts');
    const second = join(workspace, 'second.ts');
    writeFileSync(first, 'export const first = 1;\n');
    writeFileSync(second, 'export const second = 2;\n');

    // The first edit is the first sign of real work, so it carries the deferred
    // recording guidance (#357, M5) -- once. That is the session's one in-turn
    // ask, on Codex as on every client (#594): the nudge due at the second edit
    // is not sent on top of it.
    const opening = run(POST, editPayload('semantic-1', first));
    expect(opening.hookSpecificOutput.additionalContext).toContain(
      'Record what you work out'
    );
    const output = run(POST, editPayload('semantic-1', second));
    const context = String(output?.hookSpecificOutput?.additionalContext ?? '');
    expect(context).not.toContain('Record what you work out');
    expect(context).not.toContain('edits this session');

    // When the nudge is the first ask, it names the files actually edited.
    env.TOKEN_OPTIMIZER_NUDGE_AFTER = '1';
    const named = run(POST, editPayload('semantic-1b', second));
    const nudge = named.hookSpecificOutput.additionalContext;
    expect(nudge).toContain('wiki_write');
    expect(nudge).toContain('second.ts');
    expect(nudge).not.toContain('Record what you work out');
  });

  test('holds the harvest for the next turn instead of continuing this one', () => {
    // #614's paid campaign: the continuation re-read the whole context on 26 of
    // 38 Codex turns and made the product cost 1.41x no optimizer.
    const file = join(workspace, 'decision.ts');
    writeFileSync(file, 'export const selected = true;\n');
    run(POST, editPayload('semantic-held', file));
    const stop = {
      hook_event_name: 'Stop',
      session_id: 'semantic-held',
      transcript_path: join(workspace, 'rollout.jsonl'),
      cwd: workspace,
      model: 'gpt-5.6-sol',
      stop_hook_active: false,
    };
    expect(run(STOP, stop)).toEqual({});
    const next = run(POST, editPayload('semantic-held', file));
    expect(next.hookSpecificOutput.additionalContext).toMatch(/Semantic harvest for the previous turn/);
    expect(next.hookSpecificOutput.additionalContext).toMatch(/active gpt-5\.6-sol model/i);
  });

  test('with TOKEN_OPTIMIZER_HARVEST_TURN=1, continues gpt-5.6-sol once to perform its own harvest', () => {
    env.TOKEN_OPTIMIZER_HARVEST_TURN = '1';
    const file = join(workspace, 'decision.ts');
    writeFileSync(file, 'export const selected = true;\n');
    run(POST, editPayload('semantic-2', file));

    const payload = {
      hook_event_name: 'Stop',
      session_id: 'semantic-2',
      transcript_path: join(workspace, 'rollout.jsonl'),
      cwd: workspace,
      model: 'gpt-5.6-sol',
      stop_hook_active: false,
      last_assistant_message: 'Implementation complete.',
    };
    const output = run(STOP, payload);

    expect(output.decision).toBe('block');
    expect(output.reason).toMatch(/active gpt-5\.6-sol model/i);
    expect(output.reason).toContain('wiki_write');
    expect(output.reason).toMatch(/do not delegate/i);

    expect(run(STOP, { ...payload, stop_hook_active: true })).toEqual({});
    // Some clients clear stop_hook_active after the continuation completes.
    // The persisted edit watermark must still prevent a third Stop loop.
    expect(run(STOP, { ...payload, stop_hook_active: false })).toEqual({});
  });

  test('does not interrupt a read-only turn', () => {
    expect(
      run(STOP, {
        hook_event_name: 'Stop',
        session_id: 'read-only',
        cwd: workspace,
        model: 'gpt-5.6-sol',
        stop_hook_active: false,
      })
    ).toEqual({});
  });
});
