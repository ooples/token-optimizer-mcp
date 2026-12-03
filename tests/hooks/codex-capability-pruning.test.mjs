/**
 * Codex capability pruning (src/hooks-core/codexprune.mjs).
 *
 * Each test pins a property the design depends on: that a capability is
 * switched off only on evidence, that the person asking for it gives it back,
 * that the user's own config text survives a write and a restore byte for
 * byte, that a config Codex would refuse to parse is never produced, and that
 * the global ~/.codex/config.toml is never written as if it were a project's.
 */

import { afterAll, describe, expect, test } from '@jest/globals';
import { execFileSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  BLOCK_END,
  belongsTo,
  capabilityOfCall,
  codexSessionUsage,
  configPath,
  isTrusted,
  parseConfig,
  renderBlock,
  restoreCodex,
  runCodexFold,
  runCodexMeasure,
  scheduleCodexFold,
  writeCodexConfig,
} from '../../src/hooks-core/codexprune.mjs';

const work = mkdtempSync(join(tmpdir(), 'codex-capability-pruning-'));
afterAll(() => rmSync(work, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }));

let counter = 0;
const fresh = (name) => {
  const dir = join(work, `${name}-${(counter += 1)}`);
  mkdirSync(dir, { recursive: true });
  return dir;
};

/** A repository, a Codex home that trusts it (unless told not to), and a state dir. */
function setup({ trusted = true } = {}) {
  const root = fresh('repo');
  mkdirSync(join(root, '.git', 'info'), { recursive: true });
  const home = fresh('codex-home');
  const key = root.replace(/'/g, '');
  writeFileSync(
    join(home, 'config.toml'),
    `model = "x"\n\n[projects.'${process.platform === 'win32' ? key.toLowerCase() : key}']\ntrust_level = "${trusted ? 'trusted' : 'untrusted'}"\n`
  );
  mkdirSync(join(home, 'sessions', '2026', '11', '07'), { recursive: true });
  return { root, home, dir: fresh('state'), sessions: join(home, 'sessions') };
}

const IMAGE = { type: 'ImageView', path: 'file:///shot.png' };

const at = (minutes) => new Date(Date.UTC(2026, 10, 7, 12, minutes)).toISOString();

function rollout(sessions, id, cwd, { prompts = 6, calls = [], items = [], said = 'fix the failing test' } = {}) {
  const lines = [{ timestamp: at(0), type: 'session_meta', payload: { id, cwd, cli_version: '0.167.0' } }];
  for (let index = 0; index < prompts; index += 1) {
    lines.push({
      timestamp: at(index + 1),
      type: 'event_msg',
      payload: { type: 'item_completed', item: { type: 'UserMessage', content: [{ type: 'text', text: said }] } },
    });
  }
  for (const call of calls) lines.push({ timestamp: at(30), type: 'response_item', payload: { type: 'function_call', ...call } });
  for (const item of items) lines.push({ timestamp: at(31), type: 'event_msg', payload: { type: 'item_completed', item } });
  const path = join(sessions, '2026', '11', '07', `rollout-${id}.jsonl`);
  writeFileSync(path, `${lines.map((line) => JSON.stringify(line)).join('\n')}\n`);
  return path;
}

const fold = (ctx, extra = {}) =>
  runCodexFold({ dir: ctx.dir, root: ctx.root, sessionsDir: ctx.sessions, home: ctx.home, env: {}, checkTracked: () => false, ...extra });

describe('reading a rollout', () => {
  test('sub-agent calls count, and an MCP server tool of the same name does not', () => {
    expect(capabilityOfCall('spawn_agent', 'collaboration')).toBe('multi_agent');
    expect(capabilityOfCall('collaboration.wait_agent')).toBe('multi_agent');
    expect(capabilityOfCall('send_message', 'mcp__slack__')).toBeNull();
    expect(capabilityOfCall('exec', 'functions')).toBeNull();
  });

  test('only agent-specific words count as asking for sub-agents (a restore is permanent)', () => {
    const ctx = setup();
    const said = (text) =>
      codexSessionUsage(rollout(ctx.sessions, `m${(counter += 1)}`, ctx.root, { prompts: 1, said: text }), {
        mentionCandidates: ['multi_agent'],
      }).mentioned;
    expect(said('spawn 3 sub-agents for this')).toEqual(['multi_agent']);
    expect(said('run the agents in parallel')).toEqual(['multi_agent']);
    expect(said('run the tests in parallel')).toEqual([]);
    expect(said('spawn a process and wait for it')).toEqual([]);
  });

  test('the plugin-install, apps and sleep calls are recognised by their real shapes', () => {
    // As recorded in real 0.167.0 rollouts on this machine.
    expect(capabilityOfCall('sleep', 'clock')).toBe('sleep_tool');
    expect(capabilityOfCall('_search_issues', 'mcp__codex_apps__github')).toBe('apps');
    expect(capabilityOfCall('mcp__codex_apps__github._search_issues')).toBe('apps');
    expect(capabilityOfCall('request_plugin_install')).toBe('tool_suggest');
    // Another MCP server's `sleep` is not Codex's clock.
    expect(capabilityOfCall('sleep', 'mcp__timer__')).toBeNull();
    expect(capabilityOfCall('sleep', 'timers')).toBeNull();
  });

  test('a repository that sleeps or uses apps keeps them; the plugin advert goes', () => {
    const ctx = setup();
    rollout(ctx.sessions, 's1', ctx.root, { calls: [{ name: 'sleep', namespace: 'clock' }] });
    rollout(ctx.sessions, 's2', ctx.root, { calls: [{ name: '_search_issues', namespace: 'mcp__codex_apps__github' }] });
    const applied = fold(ctx).applied;
    expect(applied).toContain('tool_suggest');
    expect(applied).not.toContain('sleep_tool');
    expect(applied).not.toContain('apps');
  });

  test('only specific words ask for the new capabilities back', () => {
    const ctx = setup();
    const said = (text) =>
      codexSessionUsage(rollout(ctx.sessions, `w${(counter += 1)}`, ctx.root, { prompts: 1, said: text }), {
        mentionCandidates: ['tool_suggest', 'apps', 'sleep_tool'],
      }).mentioned.sort();
    expect(said('install the figma plugin')).toEqual(['tool_suggest']);
    expect(said('use the GitHub connector for this')).toEqual(['apps']);
    expect(said('wait 30 seconds, then check')).toEqual(['sleep_tool']);
    expect(said('fix the app crash and wait for CI')).toEqual([]);
    expect(said('the process should sleep less')).toEqual([]);
  });

  test('typed prompts, code-mode extension calls and image views are all seen', () => {
    const ctx = setup();
    const path = rollout(ctx.sessions, 'a', ctx.root, {
      prompts: 3,
      items: [
        { type: 'Extension', kind: 'collaboration.spawn_agent' },
        { type: 'ImageView', path: 'file:///x.png' },
      ],
    });
    const usage = codexSessionUsage(path);
    expect(usage.prompts).toBe(3);
    expect(usage.used.sort()).toEqual(['multi_agent', 'view_image']);
  });

  test('a session in a nested repository belongs to that repository, not its parent', () => {
    const ctx = setup();
    const nested = join(ctx.root, 'vendor', 'lib');
    mkdirSync(join(nested, '.git'), { recursive: true });
    expect(belongsTo(join(ctx.root, 'src'), ctx.root)).toBe(true);
    expect(belongsTo(nested, ctx.root)).toBe(false);
    expect(belongsTo(join(nested, 'src'), ctx.root)).toBe(false);
  });
});

describe('the decision', () => {
  test('unused over the evidence threshold is switched off; used in this repo is not', () => {
    const ctx = setup();
    rollout(ctx.sessions, 's1', ctx.root, { items: [{ type: 'ImageView', path: 'file:///a.png' }] });
    rollout(ctx.sessions, 's2', ctx.root);
    const summary = fold(ctx);
    expect(summary.applied).toEqual(['multi_agent', 'tool_suggest', 'sleep_tool']);
    const text = readFileSync(configPath(ctx.root), 'utf8');
    expect(text).toMatch(/^# >>> token-optimizer/);
    expect(text).toContain('features.multi_agent = false\nagents.enabled = false\n');
    expect(text).toContain('features.tool_suggest = false\n');
    expect(text).not.toContain('features.apps');
    expect(text).toContain('features.sleep_tool = false\n');
    expect(text).not.toContain('view_image');
    expect(readFileSync(join(ctx.root, '.git', 'info', 'exclude'), 'utf8')).toContain('.codex/config.toml');
  });

  test('one session alone never decides', () => {
    const ctx = setup();
    rollout(ctx.sessions, 'only', ctx.root, { prompts: 400 });
    expect(fold(ctx).applied).toEqual([]);
  });

  test('another repository’s sessions are not this one’s evidence', () => {
    const ctx = setup();
    const other = fresh('other');
    rollout(ctx.sessions, 'o1', other);
    rollout(ctx.sessions, 'o2', other);
    expect(fold(ctx).folded).toBe(0);
  });

  test('asking for sub-agents in words gives the capability back, for good', () => {
    const ctx = setup();
    rollout(ctx.sessions, 's1', ctx.root, { items: [IMAGE] });
    rollout(ctx.sessions, 's2', ctx.root);
    expect(fold(ctx).applied).toEqual(['multi_agent', 'tool_suggest', 'sleep_tool']);
    rollout(ctx.sessions, 's3', ctx.root, { prompts: 1, said: 'spawn sub-agents to do these in parallel' });
    const after = fold(ctx);
    expect(after.applied).not.toContain('multi_agent');
    expect(after.restored).toContain('multi_agent');
    expect(readFileSync(configPath(ctx.root), 'utf8')).not.toContain('multi_agent');
    for (let index = 4; index < 12; index += 1) rollout(ctx.sessions, `s${index}`, ctx.root);
    expect(fold(ctx).applied).not.toContain('multi_agent');
  });

  test('an untrusted project stays a proposal, and says why', () => {
    const ctx = setup({ trusted: false });
    rollout(ctx.sessions, 's1', ctx.root);
    rollout(ctx.sessions, 's2', ctx.root);
    const summary = fold(ctx);
    expect(summary.applied).toEqual([]);
    expect(summary.pending).toContain('multi_agent');
    expect(summary.blocked).toMatch(/does not trust/);
  });

  test('propose mode never writes', () => {
    const ctx = setup();
    rollout(ctx.sessions, 's1', ctx.root);
    rollout(ctx.sessions, 's2', ctx.root);
    const summary = fold(ctx, { env: { TOKEN_OPTIMIZER_TOOLPRUNE: 'propose' } });
    expect(summary.pending).toContain('multi_agent');
    expect(() => readFileSync(configPath(ctx.root), 'utf8')).toThrow();
  });
});

describe('the config file', () => {
  test.each(['off', 'propose', 'auto'])('repairs only the old managed apps line in %s mode without saved state', (mode) => {
    const ctx = setup();
    const path = configPath(ctx.root);
    mkdirSync(join(ctx.root, '.codex'));
    const user = '# personal config\r\nmodel = "x"\r\n';
    writeFileSync(path, renderBlock(['apps', 'sleep_tool'], '\r\n') + '\r\n' + user);
    const env = { TOKEN_OPTIMIZER_TOOLPRUNE: mode, CODEX_HOME: ctx.home };
    const run = mode === 'off'
      ? () => scheduleCodexFold({ dir: ctx.dir, root: ctx.root, env })
      : () => fold(ctx, { env });
    run();
    const expected = renderBlock(['sleep_tool'], '\r\n') + '\r\n' + user;
    expect(readFileSync(path, 'utf8')).toBe(expected);
    run();
    expect(readFileSync(path, 'utf8')).toBe(expected);
  });

  test('a legacy apps-only block disappears while an explicit user policy survives', () => {
    const ctx = setup();
    const path = configPath(ctx.root);
    mkdirSync(join(ctx.root, '.codex'));
    const user = 'features.apps = false\n';
    writeFileSync(path, renderBlock(['apps']) + '\n' + user);
    fold(ctx);
    expect(readFileSync(path, 'utf8')).toBe(user);
  });

  test.each(['auto', 'propose', 'off'])('a user features table wins against a mixed legacy block in %s mode', (mode) => {
    const ctx = setup();
    mkdirSync(join(ctx.root, '.codex'));
    const path = configPath(ctx.root);
    const user = '[features]\napps = false\n';
    writeFileSync(path, renderBlock(['apps', 'multi_agent']) + '\n' + user);
    fold(ctx, { env: { TOKEN_OPTIMIZER_TOOLPRUNE: mode } });
    expect(readFileSync(path, 'utf8')).toBe(user);
  });

  test('an empty ledger still honors explicit keep settings', () => {
    const ctx = setup();
    mkdirSync(join(ctx.root, '.codex'));
    const path = configPath(ctx.root);
    writeFileSync(path, renderBlock(['apps', 'sleep_tool', 'tool_suggest']));
    fold(ctx, { env: { TOKEN_OPTIMIZER_TOOLPRUNE_KEEP: 'sleep_tool' } });
    expect(readFileSync(path, 'utf8')).toBe(renderBlock(['tool_suggest']));
  });

  test('repairs a conflicting fragment of a manually edited legacy block', () => {
    const ctx = setup();
    mkdirSync(join(ctx.root, '.codex'));
    const path = configPath(ctx.root);
    const user = '[features]\napps = true\n';
    const block = renderBlock(['multi_agent', 'apps']).replace('agents.enabled = false\n', '# my note\n');
    writeFileSync(path, block + '\n' + user);
    fold(ctx, { env: { TOKEN_OPTIMIZER_TOOLPRUNE: 'propose' } });
    const result = readFileSync(path, 'utf8');
    expect(result).not.toContain('features.multi_agent = false');
    expect(result).not.toContain('features.apps = false');
    expect(result).toContain('# my note\n');
    expect(result.endsWith(user)).toBe(true);
  });

  test('adding a capability keeps hand-written lines inside the block', () => {
    const ctx = setup();
    mkdirSync(join(ctx.root, '.codex'));
    const path = configPath(ctx.root);
    const user = '# mine\nmodel = "o3"\n';
    const block = renderBlock(['sleep_tool']).replace(BLOCK_END, 'features.apps = false # manual policy\n# keep me\n' + BLOCK_END);
    writeFileSync(path, block + '\n' + user);
    const written = writeCodexConfig(ctx.root, ['sleep_tool', 'multi_agent'], { home: ctx.home, checkTracked: () => false });
    expect(written.ok).toBe(true);
    expect(written.added).toEqual(['multi_agent']);
    const text = readFileSync(path, 'utf8');
    expect(text).toContain('features.apps = false # manual policy\n# keep me\n');
    expect(parseConfig(text).owned.sort()).toEqual(['multi_agent', 'sleep_tool']);
    expect(text.endsWith('\n' + user)).toBe(true);
  });

  test('an explicit restore clears what is left of a hand-edited capability', () => {
    const ctx = setup();
    mkdirSync(join(ctx.root, '.codex'));
    const path = configPath(ctx.root);
    const user = '# mine\nmodel = "o3"\n';
    // The user deleted only agents.enabled; features.multi_agent = false still switches it off.
    writeFileSync(path, renderBlock(['multi_agent', 'sleep_tool']).replace('agents.enabled = false\n', '') + '\n' + user);
    expect(parseConfig(readFileSync(path, 'utf8')).partial).toEqual(['multi_agent']);
    const result = restoreCodex({ dir: ctx.dir, root: ctx.root, home: ctx.home, ids: ['multi_agent'] });
    expect(result).toEqual({ ok: true, restored: ['multi_agent'] });
    const text = readFileSync(path, 'utf8');
    expect(text).not.toContain('features.multi_agent = false');
    expect(parseConfig(text).owned).toEqual(['sleep_tool']);
    expect(text.endsWith(user)).toBe(true);
  });

  test('restore-all clears a hand-edited capability as well as the owned ones', () => {
    const ctx = setup();
    mkdirSync(join(ctx.root, '.codex'));
    const path = configPath(ctx.root);
    const user = '# mine\n';
    writeFileSync(path, renderBlock(['multi_agent', 'sleep_tool']).replace('agents.enabled = false\n', '') + '\n' + user);
    const result = restoreCodex({ dir: ctx.dir, root: ctx.root, home: ctx.home });
    expect(result.ok).toBe(true);
    expect([...result.restored].sort()).toEqual(['multi_agent', 'sleep_tool']);
    expect(readFileSync(path, 'utf8')).toBe(user);
  });

  test('a manual restore removes tracked overrides even when the ledger is missing', () => {
    const ctx = setup();
    mkdirSync(join(ctx.root, '.codex'));
    const path = configPath(ctx.root);
    writeFileSync(path, renderBlock(['sleep_tool']));
    execFileSync('git', ['init', '-q'], { cwd: ctx.root });
    execFileSync('git', ['add', '-f', '.codex/config.toml'], { cwd: ctx.root });
    const result = restoreCodex({ dir: ctx.dir, root: ctx.root, home: ctx.home });
    expect(result).toEqual({ ok: true, restored: ['sleep_tool'] });
    expect(readFileSync(path, 'utf8')).toBe('');
  });

  test('the user’s text survives a write and a restore byte for byte, CRLF included', () => {
    const ctx = setup();
    const original = '# mine\r\n[shell_environment_policy]\r\ninherit = "core"\r\n';
    mkdirSync(join(ctx.root, '.codex'), { recursive: true });
    writeFileSync(configPath(ctx.root), original);
    const written = writeCodexConfig(ctx.root, ['multi_agent'], { home: ctx.home, checkTracked: () => false });
    expect(written.ok).toBe(true);
    const text = readFileSync(configPath(ctx.root), 'utf8');
    expect(text.endsWith(original)).toBe(true);
    expect(parseConfig(text).owned).toEqual(['multi_agent']);
    expect(writeCodexConfig(ctx.root, [], { home: ctx.home }).removed).toEqual(['multi_agent']);
    expect(readFileSync(configPath(ctx.root), 'utf8')).toBe(original);
  });

  test('a [features] table of the user’s is never defined twice, even after the block exists', () => {
    const ctx = setup();
    mkdirSync(join(ctx.root, '.codex'), { recursive: true });
    writeFileSync(configPath(ctx.root), '[features]\nweb_search = true\n');
    const refused = writeCodexConfig(ctx.root, ['multi_agent'], { home: ctx.home, checkTracked: () => false });
    expect(refused.ok).toBe(true);
    expect(refused.added).toEqual([]);
    expect(refused.reason).toMatch(/\[features\]/);
    expect(readFileSync(configPath(ctx.root), 'utf8')).toBe('[features]\nweb_search = true\n');

    // The block was written first; the person added [features] afterwards.
    writeFileSync(configPath(ctx.root), '');
    expect(writeCodexConfig(ctx.root, ['multi_agent'], { home: ctx.home, checkTracked: () => false }).added).toEqual(['multi_agent']);
    writeFileSync(configPath(ctx.root), `${readFileSync(configPath(ctx.root), 'utf8')}\n[features]\nweb_search = true\n`);
    const repaired = writeCodexConfig(ctx.root, ['multi_agent'], { home: ctx.home, checkTracked: () => false });
    expect(repaired.removed).toEqual(['multi_agent']);
    expect(readFileSync(configPath(ctx.root), 'utf8')).not.toContain('features.multi_agent');
  });

  test('a generated-looking line inside a hand-written multiline string is not an assignment', () => {
    const ctx = setup();
    mkdirSync(join(ctx.root, '.codex'));
    const path = configPath(ctx.root);
    const note = 'notes = """\nfeatures.apps = false\n"""\n';
    writeFileSync(path, renderBlock(['sleep_tool']).replace(BLOCK_END, note + BLOCK_END));
    expect(parseConfig(readFileSync(path, 'utf8')).owned).toEqual(['sleep_tool']);
    const written = writeCodexConfig(ctx.root, [], { home: ctx.home, checkTracked: () => false });
    expect(written.removed).toEqual(['sleep_tool']);
    const text = readFileSync(path, 'utf8');
    expect(text).toContain(note);
    expect(text).not.toContain('features.sleep_tool = false');
  });

  test('adding a capability keeps what is left of a hand-edited one it does not touch', () => {
    const ctx = setup();
    mkdirSync(join(ctx.root, '.codex'));
    const path = configPath(ctx.root);
    writeFileSync(path, renderBlock(['multi_agent']).replace('agents.enabled = false\n', ''));
    const written = writeCodexConfig(ctx.root, ['sleep_tool'], { home: ctx.home, checkTracked: () => false });
    expect(written.added).toEqual(['sleep_tool']);
    const text = readFileSync(path, 'utf8');
    expect(text).toContain('features.multi_agent = false\n');
    expect(parseConfig(text).partial).toEqual(['multi_agent']);
  });

  test('a key set by hand inside the block is not written a second time', () => {
    const ctx = setup();
    mkdirSync(join(ctx.root, '.codex'));
    const path = configPath(ctx.root);
    writeFileSync(path, renderBlock(['multi_agent']).replace(BLOCK_END, 'features.sleep_tool = true # policy\n' + BLOCK_END));
    const written = writeCodexConfig(ctx.root, ['multi_agent', 'sleep_tool', 'tool_suggest'], {
      home: ctx.home,
      checkTracked: () => false,
    });
    expect(written.skipped).toEqual(['sleep_tool']);
    expect(written.added).toEqual(['tool_suggest']);
    expect(written.reason).toContain('features.sleep_tool');
    const text = readFileSync(path, 'utf8');
    expect(text).toContain('features.sleep_tool = true # policy\n');
    expect(text).not.toContain('features.sleep_tool = false');
  });

  test.each(['auto', 'propose', 'off'])('a tracked config still loses the legacy apps override in %s mode', (mode) => {
    const ctx = setup();
    mkdirSync(join(ctx.root, '.codex'));
    const path = configPath(ctx.root);
    const user = 'model = "x"\n';
    writeFileSync(path, renderBlock(['apps']) + '\n' + user);
    rollout(ctx.sessions, 't1', ctx.root, { items: [IMAGE] });
    rollout(ctx.sessions, 't2', ctx.root);
    const env = { TOKEN_OPTIMIZER_TOOLPRUNE: mode, CODEX_HOME: ctx.home };
    if (mode === 'off') scheduleCodexFold({ dir: ctx.dir, root: ctx.root, env, checkTracked: () => true });
    else fold(ctx, { env, checkTracked: () => true });
    // The override is gone, and the capabilities the fold wanted to add were not written to the team's file.
    expect(readFileSync(path, 'utf8')).toBe(user);
  });

  test('the ledger forgets what the file no longer switches off after an interrupted repair', () => {
    const ctx = setup();
    rollout(ctx.sessions, 'r1', ctx.root, { items: [IMAGE] });
    rollout(ctx.sessions, 'r2', ctx.root);
    expect(fold(ctx).applied).toEqual(['multi_agent', 'tool_suggest', 'sleep_tool']);
    // A repair took multi_agent out of the file, but its ledger save failed.
    writeFileSync(configPath(ctx.root), renderBlock(['tool_suggest', 'sleep_tool']));
    const after = fold(ctx, { env: { TOKEN_OPTIMIZER_TOOLPRUNE: 'propose' } });
    expect(after.applied).toEqual(['tool_suggest', 'sleep_tool']);
    expect(after.pending).toContain('multi_agent');
  });

  test('a config tracked by git is the team’s and is left alone', () => {
    const ctx = setup();
    mkdirSync(join(ctx.root, '.codex'), { recursive: true });
    writeFileSync(configPath(ctx.root), 'model = "x"\n');
    const result = writeCodexConfig(ctx.root, ['multi_agent'], { home: ctx.home, checkTracked: () => true });
    expect(result).toEqual({ ok: false, reason: '.codex/config.toml is tracked by git' });
  });

  test('the global config is never written as a project’s', () => {
    const home = fresh('home');
    const codexHome = join(home, '.codex');
    mkdirSync(codexHome, { recursive: true });
    writeFileSync(join(codexHome, 'config.toml'), `[projects.'${home.toLowerCase()}']\ntrust_level = "trusted"\n`);
    const result = writeCodexConfig(home, ['multi_agent'], { home: codexHome, checkTracked: () => false });
    expect(result.ok).toBe(false);
    expect(result.reason).toMatch(/global/);
    expect(readFileSync(join(codexHome, 'config.toml'), 'utf8')).not.toContain('multi_agent');
  });

  test('trust is read for exactly this root, quoted either way', () => {
    const ctx = setup();
    expect(isTrusted(ctx.root, { home: ctx.home })).toBe(true);
    expect(isTrusted(join(ctx.root, 'sub'), { home: ctx.home })).toBe(false);
    const escaped = ctx.root.replace(/\\/g, '\\\\');
    writeFileSync(join(ctx.home, 'config.toml'), `[projects."${process.platform === 'win32' ? escaped.toLowerCase() : escaped}"]\ntrust_level = "trusted"\n`);
    expect(isTrusted(ctx.root, { home: ctx.home })).toBe(true);
  });

  test('a manual restore gives everything back and it is never switched off again', () => {
    const ctx = setup();
    rollout(ctx.sessions, 's1', ctx.root, { items: [IMAGE] });
    rollout(ctx.sessions, 's2', ctx.root);
    expect(fold(ctx).applied).toEqual(['multi_agent', 'tool_suggest', 'sleep_tool']);
    expect(restoreCodex({ dir: ctx.dir, root: ctx.root, home: ctx.home }).restored).toEqual(['multi_agent', 'tool_suggest', 'sleep_tool']);
    rollout(ctx.sessions, 's3', ctx.root);
    const again = fold(ctx).applied;
    for (const id of ['multi_agent', 'tool_suggest', 'apps', 'sleep_tool']) expect(again).not.toContain(id);
  });
});

describe('per-prompt costs for the task report (review on #610)', () => {
  const tokens = (minute, input, cached, output) => ({
    timestamp: at(minute), type: 'event_msg',
    payload: { type: 'token_count', info: { last_token_usage: { input_tokens: input, cached_input_tokens: cached, output_tokens: output } } },
  });
  const promptAt = (minute) => ({
    timestamp: at(minute), type: 'event_msg',
    payload: { type: 'item_completed', item: { type: 'UserMessage', content: [{ type: 'text', text: 'fix it' }] } },
  });
  function costed(sessions, id, cwd) {
    const lines = [{ timestamp: at(0), type: 'session_meta', payload: { id, cwd, cli_version: '0.169.0' } },
      promptAt(1), tokens(2, 1000, 800, 10), tokens(3, 1200, 1000, 20), promptAt(5), tokens(6, 2000, 1500, 40)];
    const path = join(sessions, '2026', '11', '07', `rollout-2026-11-07T12-00-00-${id}.jsonl`);
    writeFileSync(path, `${lines.map((line) => JSON.stringify(line)).join('\n')}\n`);
    return path;
  }
  // Uncached input + 0.1 x cached + 5 x output, as costUnitsOf prices Claude Code's.
  const units = (input, cached, output) => input - cached + 0.1 * cached + 5 * output;

  test('a rollout bills each token_count to the prompt open at the time', () => {
    const ctx = setup();
    const usage = codexSessionUsage(costed(ctx.sessions, 'aaaa', ctx.root));
    expect(usage.segments).toEqual([
      { at: Date.parse(at(1)), costUnits: units(1000, 800, 10) + units(1200, 1000, 20), outputTokens: 30 },
      { at: Date.parse(at(5)), costUnits: units(2000, 1500, 40), outputTokens: 40 },
    ]);
  });

  test('a repeated usage snapshot (rate-limit update) is not billed twice, but a second identical call is', () => {
    const ctx = setup();
    const counted = (minute, last, total) => ({
      timestamp: at(minute), type: 'event_msg',
      payload: { type: 'token_count', info: { last_token_usage: last, total_token_usage: total } },
    });
    const call = { input_tokens: 1000, cached_input_tokens: 800, output_tokens: 10 };
    const lines = [{ timestamp: at(0), type: 'session_meta', payload: { id: 'dup', cwd: ctx.root, cli_version: '0.169.0' } },
      promptAt(1),
      counted(2, call, { input_tokens: 1000, cached_input_tokens: 800, output_tokens: 10 }),
      counted(3, call, { input_tokens: 1000, cached_input_tokens: 800, output_tokens: 10 }),
      counted(4, call, { input_tokens: 2000, cached_input_tokens: 1600, output_tokens: 20 })];
    const path = join(ctx.sessions, '2026', '11', '07', 'rollout-2026-11-07T12-00-00-dup.jsonl');
    writeFileSync(path, `${lines.map((line) => JSON.stringify(line)).join('\n')}\n`);
    expect(codexSessionUsage(path).segments).toEqual([
      { at: Date.parse(at(1)), costUnits: 2 * units(1000, 800, 10), outputTokens: 20 },
    ]);
  });

  test('classified Codex sessions get outcomes, by the rollout id, even with pruning off', async () => {
    const { recordClassified, readTaskEvents, ARM_CLASSIFIED } = await import('../../src/hooks-core/task-ledger.mjs');
    const ctx = setup();
    const env = { TOKEN_OPTIMIZER_HOME: fresh('home'), TOKEN_OPTIMIZER_TOOLPRUNE: 'off' };
    costed(ctx.sessions, 'known-id', ctx.root);
    costed(ctx.sessions, 'other-id', ctx.root);
    expect(scheduleCodexFold({ dir: ctx.dir, root: ctx.root, env: { ...env, TOKEN_OPTIMIZER_SIDECALL: '' } })).toBe(false);
    recordClassified({ sessionId: 'known-id', gen: 1, category: 'fix', signals: [], client: 'codex', arm: ARM_CLASSIFIED }, env);
    expect(runCodexMeasure({ dir: ctx.dir, root: ctx.root, sessionsDir: ctx.sessions, env })).toEqual({ mode: 'measure', folded: 1 });
    const outcomes = () => readTaskEvents(env).filter((row) => row.k === 'outcome');
    expect(outcomes().map((row) => [row.s, row.promptAt])).toEqual([['known-id', Date.parse(at(1))], ['known-id', Date.parse(at(5))]]);
    // Costed once; the pruning store is never written by a measure.
    expect(runCodexMeasure({ dir: ctx.dir, root: ctx.root, sessionsDir: ctx.sessions, env })).toEqual({ mode: 'measure', folded: 0 });
    expect(outcomes()).toHaveLength(2);
    expect(readFileSync(join(ctx.dir, 'codexprune-measured.json'), 'utf8')).toMatch(/known-id/);
    expect(() => readFileSync(join(ctx.dir, 'codexprune.json'), 'utf8')).toThrow();
  });

  test('a regular fold whose outcome append fails still folds the rollout, and the next fold records its outcomes', async () => {
    const { recordClassified, readTaskEvents, ledgerPath, ARM_CLASSIFIED } = await import('../../src/hooks-core/task-ledger.mjs');
    const ctx = setup();
    const env = { TOKEN_OPTIMIZER_HOME: fresh('home') };
    costed(ctx.sessions, 'known-id', ctx.root);
    recordClassified({ sessionId: 'known-id', gen: 1, category: 'fix', signals: [], client: 'codex', arm: ARM_CLASSIFIED }, env);
    const outcomes = () => readTaskEvents(env).filter((row) => row.k === 'outcome');
    chmodSync(ledgerPath(env), 0o444);
    try {
      fold(ctx, { env });
    } finally {
      chmodSync(ledgerPath(env), 0o644);
    }
    expect(outcomes()).toHaveLength(0);
    const store = () => JSON.parse(readFileSync(join(ctx.dir, 'codexprune.json'), 'utf8'));
    expect(store().sessions.map((s) => s.sessionId)).toEqual(['known-id']);
    expect(store().outcomesPending).toEqual(['known-id']);
    fold(ctx, { env });
    expect(outcomes().map((row) => row.s)).toEqual(['known-id', 'known-id']);
    expect(store().outcomesPending).toEqual([]);
    fold(ctx, { env });
    expect(outcomes()).toHaveLength(2);
  });

  test('a rollout written again within the same second is folded again, so its last token_count is costed', async () => {
    const { recordClassified, readTaskEvents, ARM_CLASSIFIED } = await import('../../src/hooks-core/task-ledger.mjs');
    const { appendFileSync, statSync, utimesSync } = await import('node:fs');
    const ctx = setup();
    const env = { TOKEN_OPTIMIZER_HOME: fresh('home') };
    const path = costed(ctx.sessions, 'late-id', ctx.root);
    recordClassified({ sessionId: 'late-id', gen: 1, category: 'fix', signals: [], client: 'codex', arm: ARM_CLASSIFIED }, env);
    const first = statSync(path).mtimeMs;
    fold(ctx, { env });
    appendFileSync(path, `${JSON.stringify(tokens(7, 500, 0, 100))}\n`);
    utimesSync(path, (first + 500) / 1000, (first + 500) / 1000);
    fold(ctx, { env });
    const last = readTaskEvents(env).filter((row) => row.k === 'outcome' && row.promptAt === Date.parse(at(5))).pop();
    expect(last.cu).toBe(Math.round(units(2000, 1500, 40) + units(500, 0, 100)));
    expect(last.m).toBe(statSync(path).mtimeMs);
    expect(last.m).toBeGreaterThan(first);
  });

  test('a measure whose outcome append fails is retried, and a measured rollout stays measured however many others are', async () => {
    const { recordClassified, readTaskEvents, ledgerPath, ARM_CLASSIFIED } = await import('../../src/hooks-core/task-ledger.mjs');
    const ctx = setup();
    const env = { TOKEN_OPTIMIZER_HOME: fresh('home'), TOKEN_OPTIMIZER_TOOLPRUNE: 'off' };
    costed(ctx.sessions, 'known-id', ctx.root);
    recordClassified({ sessionId: 'known-id', gen: 1, category: 'fix', signals: [], client: 'codex', arm: ARM_CLASSIFIED }, env);
    const measure = () => runCodexMeasure({ dir: ctx.dir, root: ctx.root, sessionsDir: ctx.sessions, env });
    const outcomes = () => readTaskEvents(env).filter((row) => row.k === 'outcome');
    const checkpoint = () => JSON.parse(readFileSync(join(ctx.dir, 'codexprune-measured.json'), 'utf8'));
    // A read-only ledger still reads, but every append fails.
    chmodSync(ledgerPath(env), 0o444);
    try {
      expect(measure()).toEqual({ mode: 'measure', folded: 0 });
    } finally {
      chmodSync(ledgerPath(env), 0o644);
    }
    expect(outcomes()).toHaveLength(0);
    expect(checkpoint()).not.toHaveProperty('known-id');
    expect(measure()).toEqual({ mode: 'measure', folded: 1 });
    expect(outcomes()).toHaveLength(2);
    // More newer checkpoints than the old 2,000 cap must not evict this one.
    const newer = Date.now() + 1000;
    writeFileSync(join(ctx.dir, 'codexprune-measured.json'), JSON.stringify({
      ...checkpoint(), ...Object.fromEntries(Array.from({ length: 2000 }, (_, i) => [`other-${i}`, newer])),
    }));
    expect(measure()).toEqual({ mode: 'measure', folded: 0 });
    expect(measure()).toEqual({ mode: 'measure', folded: 0 });
    expect(outcomes()).toHaveLength(2);
  });
});
