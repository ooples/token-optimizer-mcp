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
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { tmpdir } from 'node:os';
import {
  configureClients,
  describe as describeRows,
  selection,
  takeOverStaleLock,
  unconfigureClients,
} from '../../src/scripts/configure-clients.mjs';
import {
  editJsoncArray,
  parseJsonc,
  setJsoncMember,
} from '../../src/scripts/lib/jsonc.mjs';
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

/**
 * Rewrites the install record so every item whose key contains `fragment`
 * hashes to `value` -- what an older release would have recorded writing.
 */
function recordAs(root: string, fragment: string, value: unknown) {
  const file = join(root, '.token-optimizer', 'client-config.json');
  const record = JSON.parse(readFileSync(file, 'utf8'));
  const digest = createHash('sha256')
    .update(
      typeof value === 'string'
        ? value.replace(/\r\n/g, '\n')
        : JSON.stringify(value)
    )
    .digest('hex');
  let found = 0;
  for (const client of Object.values(record.clients) as {
    owned: Record<string, string>;
  }[]) {
    for (const id of Object.keys(client.owned)) {
      if (id.includes(fragment)) {
        client.owned[id] = digest;
        found += 1;
      }
    }
  }
  expect(found).toBeGreaterThan(0);
  writeFileSync(file, JSON.stringify(record));
}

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

/** A `pid:random` lock token whose process has already exited. */
const deadToken = () =>
  `${spawnSync(process.execPath, ['-e', '']).pid}:${Math.random()}`;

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
      '.config/opencode',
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
        'opencode',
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
    // OpenCode: MCP at its user-level key, global rules, and the global
    // plugin with the hooks it runs beside its directory.
    expect(
      parseJsonc(read(root, '.config/opencode/opencode.json')).mcp[
        'token-optimizer'
      ].type
    ).toBe('local');
    expect(read(root, '.config/opencode/AGENTS.md')).toContain('smart_read');
    expect(read(root, '.config/opencode/plugins/token-optimizer.js')).toContain(
      'TokenOptimizerPlugin'
    );
    expect(
      existsSync(
        join(root, '.config/opencode/hooks/token-optimizer/pre-tool.mjs')
      )
    ).toBe(true);
  });

  it('runs the OpenCode hooks from the global plugin, and defers to a project copy', async () => {
    const root = home(['.config/opencode']);
    run(root, { only: ['opencode'] });
    const plugin = join(root, '.config/opencode/plugins/token-optimizer.js');
    const project = join(root, 'repo');
    mkdirSync(project, { recursive: true });
    const { TokenOptimizerPlugin } = await import(pathToFileURL(plugin).href);
    const hooks = await TokenOptimizerPlugin({ directory: project });
    const output = { system: [] as string[] };
    await hooks['experimental.chat.system.transform']({}, output);
    expect(output.system.join('\n')).toMatch(/token/i);

    put(project, '.opencode/plugins/token-optimizer.js', '// project copy\n');
    expect(await TokenOptimizerPlugin({ directory: project })).toEqual({});
  });

  it('a project plugin with a partial hook copy still runs the user-level entry it lacks', async () => {
    const root = home(['.config/kilo', '.config/opencode']);
    run(root, { only: ['kilo', 'opencode'] });
    const saved = process.env.XDG_CONFIG_HOME;
    process.env.XDG_CONFIG_HOME = join(root, '.config');
    try {
      for (const [client, plugin, hooks] of [
        ['kilo', 'kilo/plugin', '.kilo/hooks'],
        ['opencode', 'opencode/plugins', '.opencode/hooks'],
      ]) {
        const project = join(root, `repo-${client}`);
        const global = join(root, '.config', plugin, 'token-optimizer.js');
        const local = join(
          project,
          client === 'kilo' ? '.kilo/plugin' : '.opencode/plugins',
          'token-optimizer.js'
        );
        put(
          project,
          local.slice(project.length + 1),
          readFileSync(global, 'utf8')
        );
        // The project carries only pre-tool; session-start is the user's.
        put(project, `${hooks}/token-optimizer/pre-tool.mjs`, '');
        const globalHooks = await (
          await import(pathToFileURL(global).href)
        ).TokenOptimizerPlugin({ directory: project });
        expect(globalHooks).toEqual({});
        const projectHooks = await (
          await import(pathToFileURL(local).href)
        ).TokenOptimizerPlugin({ directory: project });
        const output = { system: [] as string[] };
        await projectHooks['experimental.chat.system.transform']({}, output);
        expect(output.system.join('\n')).toMatch(/token/i);
      }
    } finally {
      if (saved === undefined) delete process.env.XDG_CONFIG_HOME;
      else process.env.XDG_CONFIG_HOME = saved;
    }
  });

  it('a user hook that only names our script outside its command stays the user’s', () => {
    const root = home(['.gemini']);
    const mine = {
      matcher: 'write_file',
      hooks: [
        {
          type: 'command',
          command: 'node ./mine.mjs',
          description: 'like token-optimizer/hooks/post-tool.mjs',
        },
      ],
    };
    put(
      root,
      '.gemini/settings.json',
      `${JSON.stringify({ hooks: { AfterTool: [mine] } }, null, 2)}\n`
    );
    run(root, { only: ['gemini'] });
    const after = parseJsonc(read(root, '.gemini/settings.json')).hooks
      .AfterTool;
    // Not taken for ours: setup adds its own entry beside it.
    expect(after).toHaveLength(2);
    expect(after[0]).toEqual(mine);
    const env = { PATH: '', XDG_CONFIG_HOME: join(root, '.config') };
    unconfigureClients({ home: root, env, platform: 'linux', apply: true });
    expect(
      parseJsonc(read(root, '.gemini/settings.json')).hooks.AfterTool
    ).toEqual([mine]);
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

    // A project that carries its own copy AND registers it runs that one; the
    // user-level hook steps aside rather than doubling every decision. A copy
    // nothing registers never runs, so it must not silence the user-level one.
    const project = join(root, 'repo');
    installClientHooks({ client: 'cursor', cwd: project });
    expect(
      existsSync(join(project, '.cursor/hooks/token-optimizer/lib/adapter.mjs'))
    ).toBe(true);
    const fire = (session: string) =>
      spawnSync(process.execPath, [script as string], {
        input: JSON.stringify({
          hook_event_name: 'sessionStart',
          session_id: session,
          workspace_roots: [project],
        }),
        encoding: 'utf8',
        env: {
          ...process.env,
          TOKEN_OPTIMIZER_STATE_DIR: join(root, '.state'),
          TOKEN_OPTIMIZER_LOG_DIR: join(root, '.logs'),
        },
      });
    const unregistered = fire('s2');
    expect(unregistered.status).toBe(0);
    expect(unregistered.stdout).toMatch(/token/i);

    // Registering another event does not cover this one: the project's
    // preToolUse alone leaves session start to the user-level hook.
    writeFileSync(
      join(project, '.cursor/hooks.json'),
      JSON.stringify({
        version: 1,
        hooks: {
          preToolUse: [
            { command: 'node .cursor/hooks/token-optimizer/pre-tool.mjs' },
          ],
        },
      })
    );
    const otherEvent = fire('s2b');
    expect(otherEvent.status).toBe(0);
    expect(otherEvent.stdout).toMatch(/token/i);

    // A commented-out command registers nothing either.
    writeFileSync(
      join(project, '.cursor/hooks.json'),
      [
        '{',
        '  "version": 1,',
        '  "hooks": {',
        '    "sessionStart": [',
        '      // { "command": "node .cursor/hooks/token-optimizer/session-start.mjs" }',
        '    ]',
        '  }',
        '}',
      ].join('\n')
    );
    const commented = fire('s2c');
    expect(commented.status).toBe(0);
    expect(commented.stdout).toMatch(/token/i);

    writeFileSync(
      join(project, '.cursor/hooks.json'),
      JSON.stringify({
        version: 1,
        hooks: {
          sessionStart: [
            { command: 'node .cursor/hooks/token-optimizer/session-start.mjs' },
          ],
        },
      })
    );
    const shadowed = fire('s3');
    expect(shadowed.status).toBe(0);
    expect(shadowed.stdout).toBe('');
    // Logged as skipped, with its session bound -- not as an anonymous success.
    const logs = join(root, '.logs');
    const lines = readdirSync(logs)
      .flatMap((name) => read(logs, name).split('\n'))
      .filter((line) => line.includes('shadowed_by_project'));
    expect(lines.length).toBeGreaterThan(0);
    expect(lines[0]).toContain('"outcome":"skipped"');
    const skip = JSON.parse(lines[0]);
    expect(skip.sessionIdHash).toBe(
      createHash('sha256').update('s3').digest('hex').slice(0, 16)
    );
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
      '.config/opencode',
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
    expect([
      ...unconfigureClients({ home: root, env, platform: 'linux' }),
    ]).toEqual([]);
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
    // An older release configured Droid: its entry, recorded as written.
    run(root, { only: ['droid'] });
    const old = { command: 'old' };
    put(
      root,
      '.factory/mcp.json',
      `${JSON.stringify({ mcpServers: { 'token-optimizer': old } })}\n`
    );
    recordAs(root, '.factory/mcp.json#', old);
    const result = run(root, { existing: true });
    expect(status(result)).toEqual({ droid: 'configured' });
    expect(existsSync(join(root, '.cursor/mcp.json'))).toBe(false);
    expect(
      parseJsonc(read(root, '.factory/mcp.json')).mcpServers['token-optimizer']
        .command
    ).toBe('npx');
  });

  it('removes the files an older version recorded, and keeps the ones edited since', () => {
    const root = home(['.config/kilo', '.cline']);
    run(root);
    const plugin = '.config/kilo/plugin/token-optimizer.js';
    const wrapper = '.cline/hooks/PreToolUse';
    const edited = '.cline/hooks/PostToolUse';
    // What an older release wrote, and recorded writing.
    put(root, plugin, `${read(root, plugin)}\n// an older release\n`);
    put(root, wrapper, `${read(root, wrapper)}\n# an older release\n`);
    recordAs(root, plugin, read(root, plugin));
    recordAs(root, wrapper, read(root, wrapper));
    // Edited by the user after install: not what the record says we wrote.
    put(root, edited, `${read(root, edited)}\n# mine\n`);
    const env = { PATH: '', XDG_CONFIG_HOME: join(root, '.config') };
    const rows = unconfigureClients({
      home: root,
      env,
      platform: 'linux',
      apply: true,
    });
    expect(existsSync(join(root, plugin))).toBe(false);
    expect(existsSync(join(root, wrapper))).toBe(false);
    expect(read(root, edited)).toContain('# mine');
    expect(rows.notes.join('\n')).toContain('PostToolUse: kept, it was edited');
  });

  it('keeps an edited rule on reconfigure, and an edited rule kept by uninstall is not "configured"', () => {
    const root = home(['.cline']);
    run(root);
    const rule = '.cline/rules/token-optimizer.md';
    put(root, rule, 'my own edit\n');
    const again = run(root);
    expect(read(root, rule)).toBe('my own edit\n');
    expect(again.notes.join('\n')).toContain('left as you have it');
    const env = { PATH: '', XDG_CONFIG_HOME: join(root, '.config') };
    unconfigureClients({ home: root, env, platform: 'linux', apply: true });
    expect(read(root, rule)).toBe('my own edit\n');
    expect(status(run(root, { existing: true }))).toEqual({});
  });

  it('a user hook that merely names token-optimizer still keeps Cline unchanged', () => {
    const root = home(['.cline']);
    put(
      root,
      '.cline/hooks/PreToolUse',
      '#!/bin/sh\n# runs token-optimizer my way\n'
    );
    expect(status(run(root))).toEqual({ cline: 'skipped' });
  });

  it('never replaces a different token-optimizer entry setup did not write', () => {
    const root = home(['.factory']);
    const mine =
      '{\n  "mcpServers": { "token-optimizer": { "command": "mine" } }\n}\n';
    put(root, '.factory/mcp.json', mine);
    const result = run(root, { only: ['droid'] });
    expect(read(root, '.factory/mcp.json')).toBe(mine);
    expect(result.notes.join('\n')).toContain('not the one setup wrote');
    const env = { PATH: '', XDG_CONFIG_HOME: join(root, '.config') };
    unconfigureClients({ home: root, env, platform: 'linux', apply: true });
    expect(read(root, '.factory/mcp.json')).toBe(mine);
  });

  it('keeps an edited hook entry on refresh and uninstall, and does not add a second', () => {
    const root = home(['.cursor']);
    run(root);
    const file = '.cursor/hooks.json';
    const hooks = parseJsonc(read(root, file)).hooks;
    const edited = { ...hooks.preToolUse[0], timeout: 99 };
    put(
      root,
      file,
      setJsoncMember(read(root, file), ['hooks', 'preToolUse'], [edited])
    );
    const again = run(root);
    expect(parseJsonc(read(root, file)).hooks.preToolUse).toEqual([edited]);
    expect(again.notes.join('\n')).toContain('preToolUse hook');
    const env = { PATH: '', XDG_CONFIG_HOME: join(root, '.config') };
    unconfigureClients({ home: root, env, platform: 'linux', apply: true });
    const left = parseJsonc(read(root, file)).hooks;
    expect(left.preToolUse).toEqual([edited]);
    expect(left.sessionStart).toBeUndefined();
    // The kept registration still runs its script, so the runtime stays.
    expect(
      existsSync(join(root, '.cursor/hooks/token-optimizer/pre-tool.mjs'))
    ).toBe(true);
  });

  it('keeps the claim on a skipped event, so restoring the entry lets uninstall remove it', () => {
    const root = home(['.cursor']);
    run(root);
    const file = '.cursor/hooks.json';
    const original = read(root, file);
    const hooks = parseJsonc(original).hooks;
    put(
      root,
      file,
      setJsoncMember(
        original,
        ['hooks', 'preToolUse'],
        [{ ...hooks.preToolUse[0], timeout: 99 }]
      )
    );
    run(root);
    put(root, file, original);
    const env = { PATH: '', XDG_CONFIG_HOME: join(root, '.config') };
    unconfigureClients({ home: root, env, platform: 'linux', apply: true });
    expect(existsSync(join(root, file))).toBe(false);
    expect(existsSync(join(root, '.cursor/hooks/token-optimizer'))).toBe(false);
  });

  it('one recorded entry never accounts for a user copy of it', () => {
    const root = home(['.cursor']);
    run(root);
    const file = '.cursor/hooks.json';
    const entry = parseJsonc(read(root, file)).hooks.preToolUse[0];
    put(
      root,
      file,
      setJsoncMember(read(root, file), ['hooks', 'preToolUse'], [entry, entry])
    );
    const env = { PATH: '', XDG_CONFIG_HOME: join(root, '.config') };
    unconfigureClients({ home: root, env, platform: 'linux', apply: true });
    expect(parseJsonc(read(root, file)).hooks.preToolUse).toEqual([entry]);
  });

  it('never overwrites an edited hook script, nor claims one setup did not write', () => {
    const shippedRoot = home(['.cursor']);
    run(shippedRoot);
    const script = '.cursor/hooks/token-optimizer/pre-tool.mjs';
    const shippedText = read(shippedRoot, script);

    // Placed by the user before setup, byte-identical to ours.
    const root = home(['.cursor']);
    put(root, script, shippedText);
    run(root);
    const env = { PATH: '', XDG_CONFIG_HOME: join(root, '.config') };
    unconfigureClients({ home: root, env, platform: 'linux', apply: true });
    expect(read(root, script)).toBe(shippedText);

    // Written by setup, then edited: a refresh keeps the edit.
    const other = home(['.cursor']);
    run(other);
    put(other, script, `${shippedText}\n// mine\n`);
    const again = run(other);
    expect(read(other, script)).toContain('// mine');
    expect(again.notes.join('\n')).toContain('pre-tool.mjs: it was edited');
  });

  it('removes a recorded Antigravity rule even when Gemini now carries the guidance', () => {
    const root = home(['.gemini/config']);
    put(root, '.gemini/settings.json', '{}\n');
    run(root, { only: ['antigravity'] });
    const rule = '.gemini/config/rules/token-optimizer.md';
    expect(existsSync(join(root, rule))).toBe(true);
    run(root, { only: ['gemini'] });
    const gemini = read(root, '.gemini/GEMINI.md');
    put(
      root,
      '.gemini/GEMINI.md',
      gemini.replace(/(>>> -->\n)/, '$1my edit\n')
    );
    const env = { PATH: '', XDG_CONFIG_HOME: join(root, '.config') };
    unconfigureClients({ home: root, env, platform: 'linux', apply: true });
    expect(existsSync(join(root, rule))).toBe(false);
  });

  it('uninstalls from the Kilo config setup wrote, after Kilo moved to another', () => {
    const root = home(['.config/kilo']);
    run(root, { only: ['kilo'] });
    const jsonc = '.config/kilo/kilo.jsonc';
    expect(parseJsonc(read(root, jsonc)).mcp['token-optimizer']).toBeDefined();
    const theirs = '{ "mcp": {} }\n';
    put(root, '.config/kilo/kilo.json', theirs);
    const env = { PATH: '', XDG_CONFIG_HOME: join(root, '.config') };
    unconfigureClients({ home: root, env, platform: 'linux', apply: true });
    expect(existsSync(join(root, jsonc))).toBe(false);
    expect(read(root, '.config/kilo/kilo.json')).toBe(theirs);
  });

  it('touches no client file when the ownership record cannot be saved', () => {
    const root = home(['.factory']);
    // A file where the record's directory has to be.
    put(root, '.token-optimizer', 'not a directory');
    const result = run(root, { only: ['droid'] });
    expect(status(result)).toEqual({ droid: 'failed' });
    expect(existsSync(join(root, '.factory/mcp.json'))).toBe(false);
    expect(existsSync(join(root, '.factory/AGENTS.md'))).toBe(false);
  });

  it('a failed uninstall keeps what it could not remove for a retry, and is not undone by a refresh', () => {
    const root = home(['.factory']);
    run(root, { only: ['droid'] });
    const good = read(root, '.factory/mcp.json');
    put(root, '.factory/mcp.json', `${good}}{ not json`);
    const env = { PATH: '', XDG_CONFIG_HOME: join(root, '.config') };
    const failed = unconfigureClients({
      home: root,
      env,
      platform: 'linux',
      apply: true,
    });
    const row = failed.find((each) => each.failed);
    // The failure still reports the guidance it had already removed.
    expect(row?.changed?.some((path) => path.endsWith('AGENTS.md'))).toBe(true);
    // The update path does not put back the guidance that was removed.
    expect(status(run(root, { existing: true }))).toEqual({});
    put(root, '.factory/mcp.json', good);
    unconfigureClients({ home: root, env, platform: 'linux', apply: true });
    expect(existsSync(join(root, '.factory/mcp.json'))).toBe(false);
  });

  it('records what a partly failed setup wrote, so uninstall still removes it', () => {
    const root = home(['.factory', '.factory/AGENTS.md']);
    const result = run(root, { only: ['droid'] });
    expect(status(result)).toEqual({ droid: 'failed' });
    expect(
      parseJsonc(read(root, '.factory/mcp.json')).mcpServers['token-optimizer']
    ).toBeDefined();
    // Not active: an update does not finish a setup that failed.
    expect(status(run(root, { existing: true }))).toEqual({});
    const env = { PATH: '', XDG_CONFIG_HOME: join(root, '.config') };
    unconfigureClients({ home: root, env, platform: 'linux', apply: true });
    expect(existsSync(join(root, '.factory/mcp.json'))).toBe(false);
  });

  it('uninstalls Kilo from the config root setup used, after XDG_CONFIG_HOME moved', () => {
    const root = home(['.config/kilo']);
    run(root, { only: ['kilo'] });
    const jsonc = '.config/kilo/kilo.jsonc';
    expect(existsSync(join(root, jsonc))).toBe(true);
    const moved = { PATH: '', XDG_CONFIG_HOME: join(root, 'elsewhere') };
    unconfigureClients({
      home: root,
      env: moved,
      platform: 'linux',
      apply: true,
    });
    expect(existsSync(join(root, jsonc))).toBe(false);
  });

  it('keeps the Copilot scripts while an edited manifest still runs them', () => {
    const root = home(['.copilot']);
    run(root, { only: ['copilot'] });
    const manifest = '.copilot/hooks/token-optimizer.json';
    put(root, manifest, `${read(root, manifest).trimEnd()}\n\n`);
    const env = { PATH: '', XDG_CONFIG_HOME: join(root, '.config') };
    const rows = unconfigureClients({
      home: root,
      env,
      platform: 'linux',
      apply: true,
    });
    expect(existsSync(join(root, manifest))).toBe(true);
    expect(
      readdirSync(join(root, '.copilot/hooks/token-optimizer')).length
    ).toBeGreaterThan(0);
    expect(rows.notes.join('\n')).toContain('still runs it');
  });

  it('restores the execute bit of a current Cline wrapper', () => {
    if (process.platform === 'win32') return; // no execute bits to observe
    const root = home(['.cline']);
    run(root, { only: ['cline'] });
    const wrapper = join(root, '.cline/hooks/PreToolUse');
    chmodSync(wrapper, 0o644);
    // --check reports the permission-only change, and makes none.
    const planned = run(root, { only: ['cline'], check: true });
    expect(status(planned)).toEqual({ cline: 'configured' });
    expect(statSync(wrapper).mode & 0o111).toBe(0);
    expect(status(run(root, { only: ['cline'] }))).toEqual({
      cline: 'configured',
    });
    expect(statSync(wrapper).mode & 0o111).toBe(0o111);
  });

  it('keeps a hooks.json it created once the user changed its version', () => {
    const root = home(['.cursor']);
    run(root, { only: ['cursor'] });
    const file = '.cursor/hooks.json';
    put(root, file, setJsoncMember(read(root, file), ['version'], 2));
    const env = { PATH: '', XDG_CONFIG_HOME: join(root, '.config') };
    unconfigureClients({ home: root, env, platform: 'linux', apply: true });
    expect(parseJsonc(read(root, file))).toEqual({ version: 2 });
  });

  it('keeps the hook scripts when the registration could not be removed', () => {
    const root = home(['.cursor']);
    run(root, { only: ['cursor'] });
    const file = '.cursor/hooks.json';
    // Unparseable: its removal fails, so the registration stays in place.
    put(root, file, `${read(root, file)}{`);
    const env = { PATH: '', XDG_CONFIG_HOME: join(root, '.config') };
    const rows = unconfigureClients({
      home: root,
      env,
      platform: 'linux',
      apply: true,
    });
    expect(rows.some((row) => row.failed)).toBe(true);
    expect(
      existsSync(join(root, '.cursor/hooks/token-optimizer/pre-tool.mjs'))
    ).toBe(true);
  });

  it('takes over a lock its process left behind, and releases its own', () => {
    const root = home(['.factory']);
    const lock = join(root, '.token-optimizer', 'client-config.json.lock');
    put(root, '.token-optimizer/client-config.json.lock', deadToken());
    const old = new Date(Date.now() - 60 * 60_000);
    utimesSync(lock, old, old);
    expect(status(run(root, { only: ['droid'] }))).toEqual({
      droid: 'configured',
    });
    expect(existsSync(lock)).toBe(false);
  });

  it('rolls back the claim of a write that failed', () => {
    // A directory where the MCP file goes: the write fails.
    const root = home(['.factory/mcp.json']);
    expect(status(run(root, { only: ['droid'] }))).toEqual({ droid: 'failed' });
    const record = JSON.parse(
      read(root, '.token-optimizer/client-config.json')
    );
    const claims = Object.keys(record.clients.droid?.owned ?? {});
    expect(claims.some((id) => id.startsWith('json:'))).toBe(false);
  });

  it('rolls back a claim it had already published when the write then fails', () => {
    const root = home(['.factory']);
    // The profile writer refuses a file whose lock exists: the claim is saved
    // first, then the write fails.
    put(root, '.factory/mcp.json.token-optimizer.lock', '');
    expect(status(run(root, { only: ['droid'] }))).toEqual({ droid: 'failed' });
    expect(existsSync(join(root, '.factory/mcp.json'))).toBe(false);
    const record = JSON.parse(
      read(root, '.token-optimizer/client-config.json')
    );
    const claims = Object.keys(record.clients.droid?.owned ?? {});
    expect(claims.some((id) => id.includes('.factory/mcp.json'))).toBe(false);
  });

  it('fails a client whose final record save fails, and a rerun recovers it', () => {
    const root = home(['.factory']);
    const save = (
      at: string,
      record: { clients: Record<string, { active: boolean }> }
    ) => {
      if (record.clients.droid?.active) throw new Error('disk full');
      const file = join(at, '.token-optimizer', 'client-config.json');
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, JSON.stringify(record));
    };
    const failed = run(root, { only: ['droid'], save });
    expect(status(failed)).toEqual({ droid: 'failed' });
    const record = JSON.parse(
      read(root, '.token-optimizer/client-config.json')
    );
    // Not active, but every write it made is claimed.
    expect(record.clients.droid.active).toBe(false);
    expect(
      Object.keys(record.clients.droid.owned).some((id) =>
        id.includes('.factory/mcp.json')
      )
    ).toBe(true);
    expect(status(run(root, { only: ['droid'] }))).toEqual({
      droid: 'current',
    });
    expect(
      JSON.parse(read(root, '.token-optimizer/client-config.json')).clients
        .droid.active
    ).toBe(true);
    const env = { PATH: '', XDG_CONFIG_HOME: join(root, '.config') };
    unconfigureClients({ home: root, env, platform: 'linux', apply: true });
    expect(existsSync(join(root, '.factory/mcp.json'))).toBe(false);
  });

  it('never writes over a file created, or re-saved with other line endings, after planning', () => {
    const root = home(['.cursor']);
    run(root, { only: ['cursor'] });
    const dest = join(root, '.cursor/hooks/token-optimizer');
    const lib = join(dest, 'lib');
    const created = join(dest, 'post-tool.mjs');
    const crlf = join(dest, 'pre-tool.mjs');
    rmSync(created);
    const older = '// ours, older\n';
    writeFileSync(crlf, older);
    // An outdated lib file, so the installer asks about it after the entries.
    writeFileSync(join(lib, 'adapter.mjs'), older);
    const result = installClientHooks({
      client: 'cursor',
      destination: dest,
      // While asked about a lib file, two saves happen: the missing file is
      // created holding exactly "null", and the other is re-saved with CRLF.
      mayReplace: (file: string) => {
        if (file.startsWith(lib) && !existsSync(created)) {
          writeFileSync(created, 'null');
          writeFileSync(crlf, older.replace(/\n/g, '\r\n'));
        }
        return true;
      },
    });
    expect(readFileSync(created, 'utf8')).toBe('null');
    expect(readFileSync(crlf, 'utf8')).toBe('// ours, older\r\n');
    expect(result.kept).toEqual(expect.arrayContaining([created, crlf]));
  });

  it('never overwrites a hook file saved over after it was planned', () => {
    const root = home(['.cursor']);
    run(root, { only: ['cursor'] });
    const dest = join(root, '.cursor/hooks/token-optimizer');
    const first = join(dest, 'post-tool.mjs');
    const second = join(dest, 'pre-tool.mjs');
    writeFileSync(first, '// ours, older\n');
    writeFileSync(second, '// ours, older\n');
    const result = installClientHooks({
      client: 'cursor',
      destination: dest,
      // Approves both; while asked about the second, an editor saves the first.
      mayReplace: (file: string) => {
        if (file === second) writeFileSync(first, '// saved meanwhile\n');
        return true;
      },
    });
    expect(readFileSync(first, 'utf8')).toBe('// saved meanwhile\n');
    expect(result.kept).toContain(first);
    expect(readFileSync(second, 'utf8')).not.toBe('// ours, older\n');
  });

  it('uninstall exits nonzero when a client could not be fully removed', () => {
    const root = home(['.factory']);
    run(root, { only: ['droid'] });
    put(root, '.factory/mcp.json', '{ not json');
    const result = spawnSync(
      process.execPath,
      [join(process.cwd(), 'src/scripts/uninstall.mjs')],
      {
        encoding: 'utf8',
        env: {
          ...process.env,
          HOME: root,
          USERPROFILE: root,
          XDG_CONFIG_HOME: join(root, '.config'),
          PATH: '',
          TOKEN_OPTIMIZER_SETTINGS: '',
        },
      }
    );
    expect(result.stdout).toContain('could not be fully removed');
    expect(result.status).toBe(1);
  });

  it('keeps comments beside a retained hook, and edits the array JSON.parse reads', () => {
    const text = [
      '{',
      '  "hooks": {',
      '    "pre": [',
      '      {"command": "./mine.sh"}, // keep this hook',
      '      {"command": "ours"}',
      '    ]',
      '  }',
      '}',
      '',
    ].join('\n');
    const kept = editJsoncArray(
      text,
      ['hooks', 'pre'],
      (entry: { command: string }) => entry.command !== 'ours'
    );
    expect(kept).toContain('// keep this hook');
    expect(parseJsonc(kept).hooks.pre).toEqual([{ command: './mine.sh' }]);

    const twice = [
      '{',
      '  "hooks": { "pre": [ {"command": "first"} ] },',
      '  "hooks": { "pre": [ {"command": "ours"}, {"command": "mine"} ] }',
      '}',
    ].join('\n');
    const edited = editJsoncArray(
      twice,
      ['hooks', 'pre'],
      (_: unknown, at: number) => at !== 0
    );
    expect(parseJsonc(edited).hooks.pre).toEqual([{ command: 'mine' }]);
    expect(edited).toContain('"first"');
  });

  it('keeps an MCP entry the user has the same value of, which the record does not name', () => {
    const root = home(['.factory']);
    run(root, { only: ['droid'] });
    const mine = read(root, '.factory/mcp.json');
    // Same value, but the user's own: setup did not write it on this machine.
    rmSync(join(root, '.token-optimizer'), { recursive: true });
    const env = { PATH: '', XDG_CONFIG_HOME: join(root, '.config') };
    unconfigureClients({ home: root, env, platform: 'linux', apply: true });
    expect(read(root, '.factory/mcp.json')).toBe(mine);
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

  it('does not claim an identical MCP entry it finds while the client has a record', () => {
    const root = home(['.factory']);
    run(root, { only: ['droid'] });
    const file = join(root, '.token-optimizer', 'client-config.json');
    const record = JSON.parse(readFileSync(file, 'utf8'));
    const owned = record.clients.droid.owned as Record<string, string>;
    for (const id of Object.keys(owned))
      if (id.startsWith('json:')) delete owned[id];
    writeFileSync(file, JSON.stringify(record));
    const mine = read(root, '.factory/mcp.json');
    // Setup finds the user's identical entry; the record keeps the client.
    run(root, { only: ['droid'] });
    const again = JSON.parse(readFileSync(file, 'utf8'));
    expect(
      Object.keys(again.clients.droid.owned).some((id) =>
        id.startsWith('json:')
      )
    ).toBe(false);
    const env = { PATH: '', XDG_CONFIG_HOME: join(root, '.config') };
    unconfigureClients({ home: root, env, platform: 'linux', apply: true });
    expect(read(root, '.factory/mcp.json')).toBe(mine);
  });

  it('drops the claim on an entry the user edited to the value now shipped', () => {
    const root = home(['.factory']);
    run(root, { only: ['droid'] });
    const mine = read(root, '.factory/mcp.json');
    // Recorded as an older release wrote it; the file now holds what the
    // user changed it to, which happens to equal today's value.
    recordAs(root, '.factory/mcp.json#', { command: 'old' });
    run(root, { only: ['droid'] });
    const env = { PATH: '', XDG_CONFIG_HOME: join(root, '.config') };
    unconfigureClients({ home: root, env, platform: 'linux', apply: true });
    expect(read(root, '.factory/mcp.json')).toBe(mine);
  });

  it('uninstalls the Kilo and OpenCode rule, plugin and hooks from the root setup used', () => {
    const root = home(['.config/kilo', '.config/opencode']);
    run(root, { only: ['kilo', 'opencode'] });
    const written = [
      '.config/kilo/rules/token-optimizer.md',
      '.config/kilo/plugin/token-optimizer.js',
      '.config/kilo/hooks/token-optimizer/pre-tool.mjs',
      '.config/opencode/plugins/token-optimizer.js',
      '.config/opencode/hooks/token-optimizer/pre-tool.mjs',
      '.config/opencode/AGENTS.md',
    ];
    for (const file of written) expect(existsSync(join(root, file))).toBe(true);
    // An edited rule is the user's: still kept from the old root. (An edited
    // plugin would also keep the hooks it runs; see the test below.)
    const edited = '.config/kilo/rules/token-optimizer.md';
    put(root, edited, `${read(root, edited)}\n// mine\n`);
    const moved = { PATH: '', XDG_CONFIG_HOME: join(root, 'elsewhere') };
    unconfigureClients({
      home: root,
      env: moved,
      platform: 'linux',
      apply: true,
    });
    for (const file of written.filter((each) => each !== edited))
      expect(existsSync(join(root, file))).toBe(false);
    expect(read(root, edited)).toContain('// mine');
    expect(existsSync(join(root, '.config/kilo/hooks/token-optimizer'))).toBe(
      false
    );
  });

  it('keeps the claim of a hook script it could not remove, for a retry', () => {
    // Needs a directory whose entries cannot be removed: POSIX, not as root.
    if (process.platform === 'win32' || process.getuid?.() === 0) return;
    const root = home(['.cursor']);
    run(root, { only: ['cursor'] });
    const dest = join(root, '.cursor/hooks/token-optimizer');
    chmodSync(dest, 0o555);
    const env = { PATH: '', XDG_CONFIG_HOME: join(root, '.config') };
    let rows;
    try {
      rows = unconfigureClients({
        home: root,
        env,
        platform: 'linux',
        apply: true,
      });
    } finally {
      chmodSync(dest, 0o755);
    }
    expect(rows.some((row: { failed?: boolean }) => row.failed)).toBe(true);
    const record = JSON.parse(
      read(root, '.token-optimizer/client-config.json')
    );
    expect(
      Object.keys(record.clients.cursor.owned).some((id) =>
        id.startsWith('hookfile:')
      )
    ).toBe(true);
    // Once removable, uninstall finishes the job.
    unconfigureClients({ home: root, env, platform: 'linux', apply: true });
    expect(existsSync(join(dest, 'pre-tool.mjs'))).toBe(false);
  });

  it('keeps the hook scripts when the registration file cannot be removed', () => {
    // Needs a directory whose entries cannot be removed: POSIX, not as root.
    if (process.platform === 'win32' || process.getuid?.() === 0) return;
    const root = home(['.cursor']);
    run(root, { only: ['cursor'] });
    const registration = join(root, '.cursor/hooks.json');
    const script = join(root, '.cursor/hooks/token-optimizer/pre-tool.mjs');
    const before = readFileSync(registration, 'utf8');
    // .cursor refuses changes; the hook directory below it stays writable.
    chmodSync(join(root, '.cursor'), 0o555);
    const env = { PATH: '', XDG_CONFIG_HOME: join(root, '.config') };
    let rows;
    try {
      rows = unconfigureClients({
        home: root,
        env,
        platform: 'linux',
        apply: true,
      });
    } finally {
      chmodSync(join(root, '.cursor'), 0o755);
    }
    expect(rows.some((row: { failed?: boolean }) => row.failed)).toBe(true);
    expect(readFileSync(registration, 'utf8')).toBe(before);
    expect(existsSync(script)).toBe(true);
    // Once removable, uninstall finishes the job.
    unconfigureClients({ home: root, env, platform: 'linux', apply: true });
    expect(existsSync(registration)).toBe(false);
    expect(existsSync(script)).toBe(false);
  });

  it('a stale lock another process already took over is left alone', () => {
    const root = home(['.token-optimizer']);
    const lock = join(root, '.token-optimizer', 'client-config.json.lock');
    const dead = deadToken();
    writeFileSync(lock, dead);
    // A faster process removed the abandoned lock and took its own...
    const other = deadToken();
    writeFileSync(lock, other);
    // ...so the slower one, which saw the first token, must not remove it.
    takeOverStaleLock(lock, dead);
    expect(readFileSync(lock, 'utf8')).toBe(other);
    takeOverStaleLock(lock, other);
    expect(existsSync(lock)).toBe(false);
    expect(existsSync(`${lock}.takeover`)).toBe(false);
  });

  it('never takes over the lock of a holder that is still running, however old', async () => {
    const root = home(['.token-optimizer']);
    const lock = join(root, '.token-optimizer', 'client-config.json.lock');
    // A live holder that has been at it for an hour (or was paused that long).
    const holder = spawn(process.execPath, [
      '-e',
      'setTimeout(() => {}, 60000)',
    ]);
    try {
      const token = `${holder.pid}:slow`;
      writeFileSync(lock, token);
      const old = new Date(Date.now() - 60 * 60_000);
      utimesSync(lock, old, old);
      takeOverStaleLock(lock, token);
      expect(readFileSync(lock, 'utf8')).toBe(token);
      // Nor one whose holder cannot be told: no token at all.
      writeFileSync(lock, '');
      utimesSync(lock, old, old);
      takeOverStaleLock(lock, '');
      expect(existsSync(lock)).toBe(true);
    } finally {
      holder.kill();
      await new Promise((done) => holder.once('exit', done));
    }
  });

  it('never removes a takeover file it does not hold, however old', () => {
    const root = home(['.token-optimizer']);
    const lock = join(root, '.token-optimizer', 'client-config.json.lock');
    const old = new Date(Date.now() - 60 * 60_000);
    const dead = deadToken();
    writeFileSync(lock, dead);
    utimesSync(lock, old, old);
    // Old by any measure -- yet possibly just taken by a process that found
    // the previous one abandoned. Deleting it would let two take over.
    writeFileSync(`${lock}.takeover`, '');
    utimesSync(`${lock}.takeover`, old, old);
    takeOverStaleLock(lock, dead);
    expect(existsSync(`${lock}.takeover`)).toBe(true);
    expect(readFileSync(lock, 'utf8')).toBe(dead);
  });

  it('keeps the hooks a kept, edited Kilo or OpenCode plugin still runs', () => {
    const root = home(['.config/kilo', '.config/opencode']);
    run(root, { only: ['kilo', 'opencode'] });
    // One edit appends a comment; the other respells every hook path as a
    // single segment, so the word "hooks" no longer stands alone in quotes.
    const kilo = '.config/kilo/plugin/token-optimizer.js';
    put(root, kilo, `${read(root, kilo)}\n// mine\n`);
    const opencode = '.config/opencode/plugins/token-optimizer.js';
    put(
      root,
      opencode,
      read(root, opencode).replace(
        /'hooks',\s*'token-optimizer'/g,
        "'hooks/token-optimizer'"
      )
    );
    expect(read(root, opencode)).toContain("'hooks/token-optimizer'");
    const env = { PATH: '', XDG_CONFIG_HOME: join(root, '.config') };
    const rows = unconfigureClients({
      home: root,
      env,
      platform: 'linux',
      apply: true,
    });
    for (const client of ['kilo', 'opencode'])
      expect(
        existsSync(
          join(root, `.config/${client}/hooks/token-optimizer/pre-tool.mjs`)
        )
      ).toBe(true);
    expect(rows.notes.join('\n')).toContain('still runs it');
  });

  it('serializes processes that all find the same stale lock', () => {
    const root = home(['.factory', '.token-optimizer']);
    const lock = join(root, '.token-optimizer', 'client-config.json.lock');
    writeFileSync(lock, deadToken());
    const counter = join(root, 'counter');
    writeFileSync(counter, '0');
    const module = pathToFileURL(
      join(process.cwd(), 'src/scripts/configure-clients.mjs')
    ).href;
    const worker = join(root, 'worker.mjs');
    // Each holds the lock across a read, a pause and a write of a counter: two
    // holders at once would lose an increment.
    writeFileSync(
      worker,
      [
        `import { readFileSync, writeFileSync } from 'node:fs';`,
        `import { withRecordLockForTests } from ${JSON.stringify(module)};`,
        `const [, , home, counter] = process.argv;`,
        `withRecordLockForTests(home, () => {`,
        `  const n = Number(readFileSync(counter, 'utf8'));`,
        `  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);`,
        `  writeFileSync(counter, String(n + 1));`,
        `});`,
      ].join('\n')
    );
    const script = [
      `const { spawn } = require('node:child_process');`,
      `const runs = Array.from({ length: 6 }, () => new Promise((done) =>`,
      `  spawn(process.execPath, ${JSON.stringify([worker, root, counter])}, { stdio: 'inherit' }).on('exit', done)));`,
      `Promise.all(runs).then((codes) => process.exit(codes.some(Boolean) ? 1 : 0));`,
    ].join('\n');
    const result = spawnSync(process.execPath, ['-e', script], {
      encoding: 'utf8',
      timeout: 60_000,
    });
    expect(result.status).toBe(0);
    expect(readFileSync(counter, 'utf8')).toBe('6');
    expect(existsSync(lock)).toBe(false);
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
