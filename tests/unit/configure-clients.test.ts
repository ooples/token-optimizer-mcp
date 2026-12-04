/**
 * EVERY CLIENT ON THE MACHINE, NOT ONLY CLAUDE CODE.
 *
 * `token-optimizer-install` used to configure Claude Code and print a README
 * path for everything else, so Gemini CLI, Copilot CLI, Cursor and the rest
 * ran with no optimizer even on a machine where the user had asked for one.
 * configure-clients.mjs does each client's documented setup at user level.
 *
 * What this file pins is the part that makes that safe to run on someone's
 * machine: it touches only clients that are installed, only our own entries,
 * keeps every comment and hook the user wrote, steps aside where a client's
 * own channel already supplies us, and a second run changes nothing. And one
 * behavioural check: a hook it registers actually runs from where it put it.
 */

import { describe, expect, it } from '@jest/globals';
import { spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import {
  configureClients,
  describe as describeRows,
  selection,
  unconfigureClients,
} from '../../src/scripts/configure-clients.mjs';
import { parseJsonc, setJsoncMember } from '../../src/scripts/lib/jsonc.mjs';
import { installClientHooks } from '../../src/scripts/install-client-hooks.mjs';
import { mergeGuidance } from '../../src/scripts/lib/managed-block.mjs';

type Row = { id: string; status: string; changed?: string[]; reason?: string };

function home(dirs: string[] = []) {
  const root = mkdtempSync(join(tmpdir(), 'configure-clients-'));
  for (const dir of dirs) mkdirSync(join(root, dir), { recursive: true });
  return root;
}

function put(root: string, relative: string, text: string) {
  mkdirSync(dirname(join(root, relative)), { recursive: true });
  writeFileSync(join(root, relative), text);
}

const read = (root: string, relative: string) =>
  readFileSync(join(root, relative), 'utf8');

function run(root: string, options: Record<string, unknown> = {}) {
  // An empty PATH, so detection sees only the directories this test made, and
  // never a client that happens to be installed on the machine running it.
  const env = { PATH: '', XDG_CONFIG_HOME: join(root, '.config') };
  return configureClients({
    home: root,
    env,
    platform: 'linux',
    ...options,
  }) as {
    rows: Row[];
    notes: string[];
  };
}

const status = (result: { rows: Row[] }) =>
  Object.fromEntries(result.rows.map((row) => [row.id, row.status]));

describe('configure-clients', () => {
  it('configures nothing on a machine with no other client', () => {
    const root = home();
    const result = run(root);
    expect(result.rows).toEqual([]);
    expect(describeRows(result, { home: root })).toEqual([
      'No other agent client was found on this machine.',
    ]);
  });

  it('configures each installed client once, and a second run changes nothing', () => {
    const root = home([
      '.codex',
      '.copilot',
      '.gemini/config',
      '.qwen',
      '.cursor',
      '.codeium/windsurf',
      '.cline',
      '.config/kilo',
      '.config/amp',
      '.continue',
      '.config/crush',
      '.factory',
      '.config/zed',
    ]);
    put(root, '.gemini/settings.json', '{}\n');
    const first = run(root);
    expect(Object.values(status(first)).every((s) => s === 'configured')).toBe(
      true
    );
    expect(Object.keys(status(first)).sort()).toEqual(
      [
        'amp',
        'antigravity',
        'cline',
        'codex',
        'continue',
        'copilot',
        'crush',
        'cursor',
        'droid',
        'gemini',
        'kilo',
        'qwen',
        'windsurf',
        'zed',
      ].sort()
    );
    const second = run(root);
    expect(Object.values(status(second)).every((s) => s === 'current')).toBe(
      true
    );

    // The MCP server each client launches, at its documented user-level key.
    expect(
      parseJsonc(read(root, '.cursor/mcp.json')).mcpServers['token-optimizer']
        .args
    ).toContain('@ooples/token-optimizer-mcp@latest');
    expect(
      parseJsonc(read(root, '.config/amp/settings.json'))['amp.mcpServers'][
        'token-optimizer'
      ]
    ).toBeDefined();
    expect(read(root, '.codex/config.toml')).toContain(
      '[mcp_servers.token-optimizer]'
    );
    expect(
      parseJsonc(read(root, '.config/kilo/kilo.jsonc')).instructions[0]
    ).toMatch(/kilo\/rules\/token-optimizer\.md$/);
    expect(
      existsSync(join(root, '.config/kilo/plugin/token-optimizer.js'))
    ).toBe(true);
    expect(
      existsSync(join(root, '.cline/hooks/token-optimizer/lib/adapter.mjs'))
    ).toBe(true);
  });

  it('keeps the comments, settings and hooks the user wrote', () => {
    const root = home(['.config/zed', '.cursor', '.factory']);
    put(
      root,
      '.config/zed/settings.json',
      '{\n  // my theme\n  "theme": "One Dark",\n}\n'
    );
    const mine = { command: './hooks/format.sh' };
    put(
      root,
      '.cursor/hooks.json',
      JSON.stringify({ version: 1, hooks: { postToolUse: [mine] } })
    );
    put(root, '.factory/AGENTS.md', '# My rules\n\nAlways run the tests.\n');

    run(root);
    run(root);

    const zed = read(root, '.config/zed/settings.json');
    expect(zed).toContain('// my theme');
    expect(parseJsonc(zed).theme).toBe('One Dark');
    expect(parseJsonc(zed).context_servers['token-optimizer']).toBeDefined();
    expect(
      read(root, '.config/zed/settings.json.before-token-optimizer')
    ).toContain('// my theme');

    // Ours appended once, after the user's, however many times it runs.
    const post = parseJsonc(read(root, '.cursor/hooks.json')).hooks.postToolUse;
    expect(post[0]).toEqual(mine);
    expect(post).toHaveLength(2);
    expect(post[1].command).toMatch(
      /\.cursor\/hooks\/token-optimizer\/post-tool\.mjs"$/
    );

    const agents = read(root, '.factory/AGENTS.md');
    expect(agents.startsWith('# My rules\n\nAlways run the tests.\n')).toBe(
      true
    );
    expect(agents.match(/token-optimizer managed guidance >>>/g)).toHaveLength(
      1
    );
  });

  it('steps aside where the client already supplies us, or the hook slot is the user’s', () => {
    const root = home([
      '.codex',
      '.gemini/extensions/token-optimizer',
      '.cline/hooks',
    ]);
    put(
      root,
      '.codex/config.toml',
      '[plugins."token-optimizer@token-optimizer"]\nenabled = true\n'
    );
    put(root, '.cline/hooks/PreToolUse', '#!/usr/bin/env sh\n./my-check.sh\n');
    const rows = run(root).rows;
    expect(status({ rows })).toEqual({
      codex: 'skipped',
      gemini: 'skipped',
      cline: 'skipped',
    });
    expect(rows.find((r) => r.id === 'cline')?.reason).toContain(
      'your own hook'
    );
    expect(existsSync(join(root, '.codex/hooks.json'))).toBe(false);
    expect(existsSync(join(root, '.gemini/settings.json'))).toBe(false);
    expect(read(root, '.cline/hooks/PreToolUse')).toBe(
      '#!/usr/bin/env sh\n./my-check.sh\n'
    );
  });

  it('gives Antigravity no second copy of guidance Gemini CLI already put in a file it loads', () => {
    const root = home(['.gemini/config']);
    put(root, '.gemini/settings.json', '{}\n');
    run(root);
    expect(read(root, '.gemini/GEMINI.md')).toContain(
      'token-optimizer managed guidance'
    );
    expect(
      existsSync(join(root, '.gemini/config/rules/token-optimizer.md'))
    ).toBe(false);
    // Antigravity alone does get its own rule.
    const alone = home(['.gemini/config']);
    run(alone);
    expect(
      existsSync(join(alone, '.gemini/config/rules/token-optimizer.md'))
    ).toBe(true);
  });

  it('changes nothing under --check, and reports what it would do', () => {
    const root = home(['.factory']);
    const result = run(root, { check: true });
    expect(status(result)).toEqual({ droid: 'configured' });
    expect(existsSync(join(root, '.factory/mcp.json'))).toBe(false);
    expect(describeRows(result, { check: true, home: root })[0]).toMatch(
      /^Factory Droid: would update ~[\\/]\.factory[\\/]mcp\.json/
    );
  });

  it('registers hooks that run from where it put them', () => {
    const root = home(['.cursor']);
    run(root);
    const command: string = parseJsonc(read(root, '.cursor/hooks.json')).hooks
      .sessionStart[0].command;
    const script = /node "([^"]+)"/.exec(command)?.[1];
    expect(script && existsSync(script)).toBe(true);
    const result = spawnSync(process.execPath, [script as string], {
      input: JSON.stringify({
        hook_event_name: 'sessionStart',
        session_id: 's',
        cwd: root,
      }),
      encoding: 'utf8',
      env: { ...process.env, TOKEN_OPTIMIZER_STATE_DIR: join(root, '.state') },
    });
    expect(result.status).toBe(0);
    expect(result.stdout).toMatch(/token/i);

    // A project that carries its own copy runs that one; the user-level hook
    // steps aside rather than doubling every decision and injection.
    const project = join(root, 'repo');
    installClientHooks({ client: 'cursor', cwd: project });
    expect(
      existsSync(join(project, '.cursor/hooks/token-optimizer/lib/adapter.mjs'))
    ).toBe(true);
    const shadowed = spawnSync(process.execPath, [script as string], {
      input: JSON.stringify({
        hook_event_name: 'sessionStart',
        session_id: 's2',
        workspace_roots: [project],
      }),
      encoding: 'utf8',
      env: { ...process.env, TOKEN_OPTIMIZER_STATE_DIR: join(root, '.state') },
    });
    expect(shadowed.status).toBe(0);
    expect(shadowed.stdout).toBe('');
  });

  it('uninstall gives back the files it started from, and keeps what the user changed', () => {
    const root = home([
      '.codex',
      '.copilot',
      '.gemini/config',
      '.qwen',
      '.cursor',
      '.codeium/windsurf',
      '.cline',
      '.config/kilo',
      '.config/amp',
      '.continue',
      '.config/crush',
      '.factory',
      '.config/zed',
    ]);
    const zed = '{\n  // my theme\n  "theme": "One Dark"\n}\n';
    const cursor = `${JSON.stringify({ version: 1, hooks: { postToolUse: [{ command: './mine.sh' }] } }, null, 2)}\n`;
    const agents = '# My rules\n';
    put(root, '.config/zed/settings.json', zed);
    put(root, '.cursor/hooks.json', cursor);
    put(root, '.factory/AGENTS.md', agents);
    put(root, '.gemini/settings.json', '{}\n');
    run(root);
    // The user edits the rule we wrote for Roo-style clients; it is theirs now.
    put(root, '.cline/rules/token-optimizer.md', 'my own edit\n');

    const env = { PATH: '', XDG_CONFIG_HOME: join(root, '.config') };
    const plan = unconfigureClients({
      home: root,
      env,
      platform: 'linux',
    }) as Array<{
      id: string;
      changed?: string[];
    }>;
    expect(plan.length).toBeGreaterThan(10);
    expect(read(root, '.config/zed/settings.json')).not.toBe(zed); // dry run by default

    unconfigureClients({ home: root, env, platform: 'linux', apply: true });
    expect(read(root, '.config/zed/settings.json')).toBe(zed);
    expect(parseJsonc(read(root, '.cursor/hooks.json')).hooks).toEqual({
      postToolUse: [{ command: './mine.sh' }],
    });
    expect(read(root, '.factory/AGENTS.md')).toBe(agents);
    // Files the install created, and that now hold nothing, are gone again.
    expect(existsSync(join(root, '.codex/config.toml'))).toBe(false);
    expect(existsSync(join(root, '.factory/mcp.json'))).toBe(false);
    expect(existsSync(join(root, '.cursor/hooks/token-optimizer'))).toBe(false);
    expect(existsSync(join(root, '.cline/hooks/PreToolUse'))).toBe(false);
    expect(
      existsSync(join(root, '.config/kilo/plugin/token-optimizer.js'))
    ).toBe(false);
    expect(read(root, '.cline/rules/token-optimizer.md')).toBe('my own edit\n');
    expect(existsSync(join(root, '.continue/config.yaml'))).toBe(false);
    // And nothing is left to do.
    expect(unconfigureClients({ home: root, env, platform: 'linux' })).toEqual(
      []
    );
  });

  it('leaves a non-list setting under hooks alone', () => {
    const root = home(['.qwen']);
    put(root, '.qwen/settings.json', '{\n  "hooks": { "enabled": true }\n}\n');
    run(root);
    const hooks = parseJsonc(read(root, '.qwen/settings.json')).hooks;
    expect(hooks.enabled).toBe(true);
    expect(Array.isArray(hooks.PreToolUse)).toBe(true);
  });

  it('refuses to append a table to an inline mcp_servers, which would break Codex', () => {
    const root = home(['.codex']);
    const inline = 'mcp_servers = { other = { command = "x" } }\n';
    put(root, '.codex/config.toml', inline);
    const result = run(root);
    expect(read(root, '.codex/config.toml')).toBe(inline);
    expect(result.notes.join('\n')).toContain(
      'add [mcp_servers.token-optimizer] yourself'
    );
  });

  it('on update, refreshes only clients that already carry our configuration', () => {
    const root = home(['.cursor', '.factory']);
    put(
      root,
      '.factory/mcp.json',
      '{\n  "mcpServers": { "token-optimizer": { "command": "old" } }\n}\n'
    );
    const result = run(root, { existing: true });
    expect(status(result)).toEqual({ droid: 'configured' });
    expect(existsSync(join(root, '.cursor/mcp.json'))).toBe(false);
    expect(
      parseJsonc(read(root, '.factory/mcp.json')).mcpServers['token-optimizer']
        .command
    ).toBe('npx');
  });

  it('removes an older version of its own hook files on uninstall', () => {
    const root = home(['.config/kilo', '.cline']);
    run(root);
    const plugin = '.config/kilo/plugin/token-optimizer.js';
    const wrapper = '.cline/hooks/PreToolUse';
    put(root, plugin, `${read(root, plugin)}\n// an older release\n`);
    put(root, wrapper, `${read(root, wrapper)}\n# an older release\n`);
    const env = { PATH: '', XDG_CONFIG_HOME: join(root, '.config') };
    unconfigureClients({ home: root, env, platform: 'linux', apply: true });
    expect(existsSync(join(root, plugin))).toBe(false);
    expect(existsSync(join(root, wrapper))).toBe(false);
  });

  it('reports under --check exactly what a run writes for Gemini and Antigravity', () => {
    const root = home(['.gemini/config']);
    put(root, '.gemini/settings.json', '{}\n');
    const planned = run(root, { check: true }).rows.flatMap(
      (row) => row.changed ?? []
    );
    expect(
      planned.some((file) =>
        /config[\\/]rules[\\/]token-optimizer\.md$/.test(file)
      )
    ).toBe(false);
  });

  it('reads TOKEN_OPTIMIZER_CONFIGURE_CLIENTS as all, none, or a list', () => {
    expect(selection({})).toEqual({ enabled: true, only: null });
    expect(selection({ TOKEN_OPTIMIZER_CONFIGURE_CLIENTS: 'off' })).toEqual({
      enabled: false,
      only: null,
    });
    expect(
      selection({ TOKEN_OPTIMIZER_CONFIGURE_CLIENTS: 'cursor, qwen' })
    ).toEqual({
      enabled: true,
      only: ['cursor', 'qwen'],
    });
  });
});

describe('jsonc editing', () => {
  it('drops trailing commas without touching the same characters inside strings', () => {
    expect(
      parseJsonc('{"a": "jq \'[.a,]\'", "b": [1, /* c */ ], "c": ", }",}')
    ).toEqual({
      a: "jq '[.a,]'",
      b: [1],
      c: ', }',
    });
  });

  it('sets one member and leaves every other byte alone', () => {
    const text =
      '{\n  // keep me\n  "a": 1, /* and me */\n  "b": { "c": 2 },\n}\n';
    const next = setJsoncMember(text, ['b', 'd'], 3);
    expect(next).toContain('// keep me');
    expect(next).toContain('/* and me */');
    expect(parseJsonc(next)).toEqual({ a: 1, b: { c: 2, d: 3 } });
    expect(parseJsonc(setJsoncMember(next, ['b', 'c'], 9)).b.c).toBe(9);
    expect(parseJsonc(setJsoncMember('', ['x', 'y'], true))).toEqual({
      x: { y: true },
    });
  });

  it('refuses to edit through a value that is not an object', () => {
    expect(() => setJsoncMember('{"a": 1}', ['a', 'b'], 2)).toThrow(
      'a is not an object'
    );
  });
});

describe('managed guidance', () => {
  it('appends once, replaces in place, and refuses an unterminated block', () => {
    const first = mergeGuidance('mine\n', 'v1').contents as string;
    const second = mergeGuidance(`${first}after\n`, 'v2').contents as string;
    expect(second.startsWith('mine\n')).toBe(true);
    expect(second).toContain('v2');
    expect(second).not.toContain('v1');
    expect(second.endsWith('after\n')).toBe(true);
    expect(
      mergeGuidance('<!-- >>> token-optimizer managed guidance >>> -->\nx', 'v')
    ).toEqual({
      refused: true,
    });
  });
});
