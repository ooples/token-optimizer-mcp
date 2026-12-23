/**
 * node bench/hooks/short-guidance.mjs
 * Paired offline replay of model-visible hook guidance. These are input tokens
 * per event. Host/model behavior and session cost require live measurement.
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { get_encoding } from 'tiktoken';
import { CLIENT_CAPABILITIES, CLIENT_HOOK_INSTALLS, nativeClientProfiles } from '../../src/hooks-core/capabilities.mjs';

const root = fileURLToPath(new URL('../../', import.meta.url));
const native = nativeClientProfiles();
const routes = ['smart_read', 'smart_edit', 'smart_write', 'smart_glob', 'smart_grep'];
const inventory = [...routes, 'wiki_write'].join(',');
const special = {
  'claude-code': 'src/plugin/hooks',
  'codex-plugin': 'src/integrations/codex/plugin/hooks',
  cline: join(CLIENT_HOOK_INSTALLS.cline.source, 'token-optimizer'),
};

function commandHooks(client, directory) {
  const hooks = join(root, special[client] ?? CLIENT_HOOK_INSTALLS[client].source);
  const invoke = (entry, payload) => {
    const child = spawnSync(process.execPath, [join(hooks, entry + '.mjs')], {
      cwd: directory, input: JSON.stringify(payload), encoding: 'utf8', timeout: 15000, windowsHide: true,
    });
    assert.equal(child.status, 0, client + ' ' + entry + ': ' + (child.error || child.stderr));
    assert.equal(child.stderr, '');
    const reply = child.stdout.trim() ? JSON.parse(child.stdout) : {};
    return reply.hookSpecificOutput?.additionalContext ?? reply.additionalContext ??
      reply.contextModification ?? reply.agent_message ?? reply.injectSteps?.[0]?.systemMessage.systemMessage ?? '';
  };
  const base = (id) => {
    if (client === 'antigravity') return { conversationId: id, workspacePaths: [directory] };
    if (client === 'cline') return { taskId: id, workspaceRoots: [directory] };
    if (client === 'copilot') return { sessionId: id, cwd: directory };
    return { session_id: id, cwd: directory };
  };
  return {
    start: (id) => invoke('session-start', { ...base(id), hook_event_name: 'SessionStart', source: 'startup' }),
    edit(id, path) {
      let edit = { tool_name: 'Write', tool_input: { file_path: path }, tool_response: { success: true } };
      if (client === 'cursor') edit = { tool_name: 'write_file', tool_input: { target_file: path }, success: true };
      if (client.startsWith('codex')) edit = { tool_name: 'apply_patch', tool_input: {
        command: '*** Begin Patch\n*** Update File: file.ts\n@@\n-a\n+b\n*** End Patch',
      } };
      if (client === 'gemini' || client === 'qwen') edit = { tool_name: 'write_file',
        tool_input: { file_path: path }, tool_response: { status: 'success' } };
      if (client === 'cline') edit = { postToolUse: { toolName: 'write_to_file', parameters: { path }, success: true } };
      if (client === 'copilot') edit = { toolName: 'write', toolArgs: JSON.stringify({ path }), success: true };
      if (client === 'antigravity') edit = { toolCall: { name: 'write_to_file', args: { TargetFile: path } }, success: true };
      if (client === 'windsurf') edit = { trajectory_id: id, agent_action_name: 'post_write_code',
        tool_info: { file_path: path, working_directory: directory } };
      const text = invoke('post-tool', { ...base(id), ...edit });
      if (client !== 'antigravity') return text;
      assert.equal(text, ''); // This protocol holds tool context for PreInvocation.
      return invoke('pre-invocation', base(id));
    },
    bash: (id) => invoke('pretooluse-router', { ...base(id), agent_id: 'worker',
      tool_name: 'Bash', tool_input: { command: 'echo hello' } }),
  };
}

// Drive the shipped plugin callbacks, including their actual command-hook subprocesses.
async function pluginHooks(client, directory) {
  const name = client === 'kilo' ? 'kilo' : 'opencode';
  const folder = join(root, 'src/integrations', name);
  cpSync(join(folder, 'hooks'), join(directory, '.' + name, 'hooks/token-optimizer'), { recursive: true });
  const file = name === 'kilo' ? '.kilo/plugin/token-optimizer.js' : '.opencode/plugins/token-optimizer.js';
  const mod = await import(pathToFileURL(join(folder, client === 'opencode-legacy' ? 'legacy' : '', file)).href);
  if (client === 'opencode') {
    const callbacks = {};
    const domain = { hook: async (key, callback) => { callbacks[key] = callback; } };
    await mod.default.setup({ location: { directory }, session: domain, tool: domain });
    return {
      async start() {
        const system = [];
        await callbacks.context({ system });
        return system.map(part => part.text).join('\n');
      },
      async edit(sessionID, filePath) {
        const event = { id: 'write', tool: 'write', sessionID, input: { filePath } };
        await callbacks['execute.before'](event);
        const result = { content: '' };
        await callbacks['execute.after']({ ...event, result, status: 'completed' });
        return result.content;
      },
    };
  }
  const hooks = await mod.TokenOptimizerPlugin({ directory });
  return {
    async start() {
      const system = [];
      await hooks['experimental.chat.system.transform']({}, { system });
      return system.join('\n');
    },
    async edit(sessionID, filePath) {
      const event = { callID: 'write', tool: 'write', sessionID };
      await hooks['tool.execute.before'](event, { args: { filePath } });
      const result = { output: '' };
      await hooks['tool.execute.after'](event, result);
      return result.output;
    },
  };
}

async function replay(client, short) {
  const directory = mkdtempSync(join(tmpdir(), 'short-guidance-'));
  const cwd = process.cwd();
  const env = process.env;
  const saved = { ...env };
  try {
    process.chdir(directory);
    mkdirSync('.git');
    const path = join(directory, 'file.ts');
    writeFileSync(path, 'export const value = 1;\n');
    for (const key of Object.keys(env)) if (key.startsWith('TOKEN_OPTIMIZER_')) delete env[key];
    Object.assign(env, {
      HOME: directory, USERPROFILE: directory, XDG_CONFIG_HOME: directory,
      CLAUDE_CONFIG_DIR: directory, CODEX_HOME: directory,
      TOKEN_OPTIMIZER_HOME: join(directory, 'home'), TOKEN_OPTIMIZER_STATE_DIR: join(directory, 'state'),
      TOKEN_OPTIMIZER_WIKI_DIR: join(directory, 'graph'), TOKEN_OPTIMIZER_SHARED_DIR: join(directory, 'graph'),
      TOKEN_OPTIMIZER_HOLDOUT: 'off', TOKEN_OPTIMIZER_HOT_UPDATE: '0', TOKEN_OPTIMIZER_PROXY_AUTOSTART: '0',
      TOKEN_OPTIMIZER_SHORT_GUIDANCE: short, TOKEN_OPTIMIZER_MCP_CAPABILITIES: inventory,
    });
    const hooks = client.startsWith('opencode') || client === 'kilo'
      ? await pluginHooks(client, directory) : commandHooks(client, directory);
    const out = {};
    if (client !== 'windsurf') {
      for (const mode of ['assist', 'advise', 'enforce']) {
        env.TOKEN_OPTIMIZER_MODE = mode;
        const text = await hooks.start(mode);
        assert.match(text, /Token optimization is active/, client);
        for (const name of routes) assert.equal(text.includes(name), mode !== 'assist', client + ' ' + mode + ' ' + name);
        assert.equal(text.includes('denied only when'), mode === 'enforce');
        assert.equal(text.includes('These are recommendations'), mode === 'advise');
        if (mode === 'enforce') assert.match(text, /same target/);
        out[mode] = text;
      }
      env.TOKEN_OPTIMIZER_MCP_CAPABILITIES = '';
      out.empty = await hooks.start('empty');
      assert.match(out.empty, /native tools/);
      assert.doesNotMatch(out.empty, /smart_/);
      env.TOKEN_OPTIMIZER_MCP_CAPABILITIES = inventory;
    }
    env.TOKEN_OPTIMIZER_MODE = 'assist';
    const held = ['claude-code', 'codex', 'codex-plugin', 'antigravity', 'windsurf'].includes(client);
    const normal = await hooks.edit('default-edit', path);
    assert.equal(normal.includes('wiki_write'), !held, client + ' default delivery: ' + normal);
    env.TOKEN_OPTIMIZER_HARVEST_TURN = '1';
    const record = await hooks.edit('opted-edit', path);
    if (client === 'windsurf') {
      assert.equal(record, '');
      const state = JSON.parse(readFileSync(join(env.TOKEN_OPTIMIZER_STATE_DIR, 'opted-edit.json'), 'utf8'));
      assert.equal(state.edits, 1);
      assert.equal(state.recordingGuided, false);
    } else {
      if (!held) assert.equal(normal, record);
      assert.match(record, /wiki_write.*anchor.*never as your last message/s, client + ' ' + record);
      assert.doesNotMatch(await hooks.edit('opted-edit', path), /Record what you work out/);
      out[held ? 'optedRecord' : 'record'] = record;
    }
    if (client === 'claude-code') {
      const responses = Array.from({ length: 7 }, () => hooks.bash('agent'));
      [out.brief] = responses;
      assert.match(out.brief, /Do not load optimizer tools.*ToolSearch/);
      assert.match(out.brief, /batch independent commands/);
      out.reminder = responses[5];
      assert.match(out.reminder, /single shell commands in a row/);
      assert.equal(responses.filter(Boolean).length, 2);
    }
    return out;
  } finally {
    for (const key of Object.keys(env)) if (!(key in saved)) delete env[key];
    Object.assign(env, saved);
    process.chdir(cwd);
    rmSync(directory, { recursive: true, force: true, maxRetries: 3 });
  }
}

const encoder = get_encoding('o200k_base');
try {
  const clients = [...Object.keys(native), 'codex-plugin', 'opencode-v1', 'opencode-legacy'];
  console.log('o200k_base tokens per hook event (current / short). No live client or model calls.');
  for (const name of clients) {
    const before = await replay(name, '0');
    const after = await replay(name, '1');
    if (name === 'claude-code' && process.env.BENCH_PAIRS) {
      writeFileSync(process.env.BENCH_PAIRS, JSON.stringify(Object.fromEntries(
        Object.entries(before).map(([key,value])=>['hook-'+key,[value,after[key]]])
      )));
    }
    const result = {};
    for (const [event, text] of Object.entries(before)) {
      const a = encoder.encode(text, 'all').length;
      const b = encoder.encode(after[event], 'all').length;
      if (event === 'assist') assert.equal(text, after[event]);
      else assert.ok(b < a, name + ' ' + event + ': ' + a + ' / ' + b);
      result[event] = a + '/' + b;
    }
    console.log(name, Object.keys(result).length ? JSON.stringify(result) : 'silent post-tool, no session-start');
  }
  console.log('Rules only, no hooks:', Object.keys(CLIENT_CAPABILITIES).filter(name => !native[name]).join(', '));
} finally {
  encoder.free();
}
