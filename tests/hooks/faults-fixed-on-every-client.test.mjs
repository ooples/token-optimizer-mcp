/**
 * The bounded state, registry and leases, through every client's OWN packaged
 * hook entry and payload shape -- not through the shared source they vendor.
 */
import { afterEach, beforeEach, describe, expect, test } from '@jest/globals';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { REPEAT_WINDOW } from '../../src/hooks-core/repeats.mjs';

const ROOT = process.cwd();
const I = 'src/integrations';
const CLIENTS = {
  'claude-code': ['src/plugin/hooks/post-tool.mjs', (s, w, f) => ({ session_id: s, cwd: w, tool_name: 'Read', tool_use_id: 'u', tool_input: { file_path: f }, tool_response: { file: { content: 'x' } } })],
  codex: [`${I}/codex/hooks/post-tool.mjs`, (s, w, f) => ({ session_id: s, cwd: w, tool_name: 'read_file', tool_input: { path: f }, tool_response: 'x' })],
  copilot: [`${I}/copilot/.github/hooks/post-tool.mjs`, (s, w, f) => ({ sessionId: s, cwd: w, toolName: 'view', toolArgs: JSON.stringify({ path: f }), toolResult: { textResultForLlm: 'x' } })],
  gemini: [`${I}/gemini/hooks/post-tool.mjs`, (s, w, f) => ({ session_id: s, cwd: w, tool: 'read_file', args: { absolute_path: f }, tool_response: { llmContent: 'x' } })],
  antigravity: [`${I}/antigravity/hooks/post-tool.mjs`, (s, w, f) => ({ conversationId: s, cwd: w, workspacePaths: [w], hookEventName: 'PostToolUse', stepIdx: 1, toolCall: { id: 'c', name: 'view_file', args: { AbsolutePath: f } } })],
  qwen: [`${I}/qwen/hooks/post-tool.mjs`, (s, w, f) => ({ session_id: s, cwd: w, tool_name: 'read_file', tool_input: { file_path: f }, tool_response: 'x' })],
  cursor: [`${I}/cursor/hooks/post-tool.mjs`, (s, w, f) => ({ session_id: s, cwd: w, tool_name: 'read_file', tool_input: { path: f }, tool_output: 'x' })],
  cline: [`${I}/cline/hooks/token-optimizer/post-tool.mjs`, (s, w, f) => ({ taskId: s, workspaceRoots: [w], postToolUse: { tool: 'read_file', parameters: { path: f }, result: 'x' } })],
  windsurf: [`${I}/windsurf/hooks/post-tool.mjs`, (s, w, f) => ({ trajectory_id: s, agent_action_name: 'post_read_code', tool_info: { file_path: f, working_directory: w } })],
};
let root;
beforeEach(() => (root = mkdtempSync(join(tmpdir(), 'every-client-'))));
afterEach(() => rmSync(root, { recursive: true, force: true, maxRetries: 5 }));

describe.each(Object.entries(CLIENTS))('%s', (client, [entry, payload]) => {
  test('shrinks an overgrown state file, registers once, and records no store failure', () => {
    const repo = join(root, 'repo');
    mkdirSync(join(repo, '.git'), { recursive: true });
    const file = join(repo, 'a.ts');
    writeFileSync(file, 'export const a = 1;\n');
    const env = { ...process.env, TOKEN_OPTIMIZER_HOME: join(root, 'home'), TOKEN_OPTIMIZER_STATE_DIR: join(root, 'state'), TOKEN_OPTIMIZER_LOG_DIR: join(root, 'logs'), HOME: root, USERPROFILE: root };
    delete env.TOKEN_OPTIMIZER_PROJECT_REGISTRY;
    delete env.TOKEN_OPTIMIZER_WIKI_DIR;
    const post = payload('sess', repo, file);
    const pre = JSON.parse(JSON.stringify(post).replace('"postToolUse"', '"preToolUse"').replace('PostToolUse', 'PreToolUse').replace('post_read_code', 'pre_read_code'));
    const run = (script, input) => {
      const r = spawnSync(process.execPath, [join(ROOT, script)], { input: JSON.stringify(input), env, encoding: 'utf8', timeout: 60_000, windowsHide: true });
      expect({ client, status: r.status, stderr: r.stderr }).toEqual({ client, status: 0, stderr: '' });
    };
    const hook = () => {
      run(client === 'claude-code' ? 'src/plugin/hooks/pretooluse-router.mjs' : entry.replace('post-tool', 'pre-tool'), pre);
      run(entry, post);
    };
    hook();
    const stateFile = readdirSync(env.TOKEN_OPTIMIZER_STATE_DIR).map((n) => join(env.TOKEN_OPTIMIZER_STATE_DIR, n)).find((p) => {
      if (!p.endsWith('.json')) return false;
      return 'toolCalls' in JSON.parse(readFileSync(p, 'utf8'));
    });
    expect(stateFile).toBeDefined();
    const state = JSON.parse(readFileSync(stateFile, 'utf8'));
    state.toolCalls = 1500;
    state.repeats = Object.fromEntries(Array.from({ length: 1500 }, (_, n) => [createHash('sha256').update(String(n)).digest('hex').slice(0, 16), { hash: 'h', call: n, saved: 0 }]));
    writeFileSync(stateFile, JSON.stringify(state));
    hook();
    expect(Object.keys(JSON.parse(readFileSync(stateFile, 'utf8')).repeats).length).toBeLessThanOrEqual(REPEAT_WINDOW);
    const registry = join(root, '.token-optimizer', 'projects.jsonl');
    expect(readFileSync(registry, 'utf8').trim().split('\n')).toHaveLength(1);
    expect(existsSync(join(env.TOKEN_OPTIMIZER_HOME, 'write-failures.jsonl'))).toBe(false);
  }, 180_000);
});
