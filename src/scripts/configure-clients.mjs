#!/usr/bin/env node
/**
 * Configures every agent client installed on this machine, at user level.
 *
 * WHY THIS EXISTS. Claude Code got the whole product from one command -- MCP
 * server, guidance, lifecycle hooks -- and every other client got a README.
 * The integrations under src/integrations were correct and complete, but each
 * one waited for a person to copy files into a dot-directory by hand, so on
 * a machine with Gemini CLI, Copilot CLI or Cursor installed beside Claude
 * Code, those clients ran with no optimizer at all. The fix is not more
 * documentation: it is doing for each client what its README says to do, at
 * the user-level locations its own documentation names, so the configuration
 * applies to every project rather than the one a person happened to copy into.
 *
 * WHAT IT TOUCHES, AND WHAT IT NEVER DOES.
 *  - Only clients found on this machine: the command is on PATH or the client's
 *    own configuration directory exists. A client that is not installed gets
 *    nothing, so no directory is created for software the user does not have.
 *  - Only our own entries. MCP servers are set under the key `token-optimizer`;
 *    hook arrays lose only the entries that run our scripts; guidance goes
 *    inside managed markers. Everything else in a file stays byte-for-byte.
 *  - A client whose own channel already supplies the integration -- the Codex
 *    plugin, the Gemini extension -- is left alone, because a second copy of
 *    the same hooks would run every hook twice.
 *  - Before the first change to a file, a copy is kept beside it as
 *    `<file>.before-token-optimizer`, and every write is atomic.
 *
 * It runs from `token-optimizer-install` and after `token-optimizer-update`
 * upgrades the package, never from npm's postinstall: installing a package is
 * not consent to edit other applications' configuration (#449).
 */

import {
  chmodSync,
  existsSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { homedir } from 'node:os';
import TOML from '@iarna/toml';
import YAML from 'yaml';
import { installClientHooks } from './install-client-hooks.mjs';
import { commandExists } from './managed-clients.mjs';
import { replaceProfile } from './profile-file.mjs';
import { deleteJsoncMember, parseJsonc, setJsoncMember } from './lib/jsonc.mjs';
import {
  GUIDANCE_BEGIN,
  mergeGuidance,
  removeGuidance,
} from './lib/managed-block.mjs';
import { isMainModule } from './lib/main-module.mjs';
import { contentMatches, normalizeEol } from './lib/text.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const SERVER = 'token-optimizer';
/** The fields Continue requires of a config.yaml, for one this creates. */
const CONTINUE_SKELETON = 'name: Local Config\nversion: 1.0.0\nschema: v1\n';

/** Forward slashes: node accepts them everywhere, and JSON need not escape them. */
const slash = (path) => path.replaceAll('\\', '/');

function shipped(root, relative) {
  // LF regardless of how git checked the file out, so what lands in a user's
  // file does not depend on the platform the package was packed on.
  return normalizeEol(
    readFileSync(join(root, 'src', 'integrations', relative), 'utf8')
  );
}

function shippedJson(root, relative) {
  return parseJsonc(shipped(root, relative));
}

/** Applies `fn` to every string in a JSON value. */
function mapStrings(value, fn) {
  if (typeof value === 'string') return fn(value);
  if (Array.isArray(value)) return value.map((item) => mapStrings(item, fn));
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [key, mapStrings(item, fn)])
    );
  }
  return value;
}

/** The script names a client's hook directory holds, for recognising our entries. */
function entryScripts(root, source) {
  return readdirSync(join(root, source)).filter((name) =>
    name.endsWith('.mjs')
  );
}

/**
 * Is this hook entry one of ours? It is when a command in it runs one of our
 * entry scripts from our hooks directory -- matched on the directory's last
 * two segments, so an entry an older version wrote is still recognised and
 * replaced rather than left to run twice.
 */
function ownedBy(directory, scripts) {
  const tail = slash(directory).split('/').filter(Boolean).slice(-2).join('/');
  const names = scripts.map((n) => n.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  const pattern = new RegExp(
    `${tail.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}/(${names.join('|')})`
  );
  return (entry) =>
    pattern.test(slash(JSON.stringify(entry)).replaceAll('//', '/'));
}

function configHome(context) {
  return context.env.XDG_CONFIG_HOME || join(context.home, '.config');
}

/** The editor user directories that VS Code-family extensions keep globalStorage in. */
function editorUserDirectories(context) {
  const names = ['Code', 'Code - Insiders', 'VSCodium', 'Cursor', 'Windsurf'];
  const base =
    context.platform === 'win32'
      ? context.env.APPDATA || join(context.home, 'AppData', 'Roaming')
      : context.platform === 'darwin'
        ? join(context.home, 'Library', 'Application Support')
        : configHome(context);
  return names.map((name) => join(base, name, 'User'));
}

/** Codex's plugin declares the server and hooks itself; a second copy would double them. */
function codexPluginEnabled(file) {
  try {
    const config = TOML.parse(readFileSync(file, 'utf8'));
    const plugin = config.plugins?.[`${SERVER}@${SERVER}`];
    return Boolean(plugin) && plugin.enabled !== false;
  } catch {
    return false;
  }
}

/**
 * Every client this can configure.
 *
 * `detect` says whether the client is on this machine; `skip` names a reason to
 * leave an installed client alone; `steps` lists what to write. Paths are the
 * user-level locations each client's own documentation names (see
 * docs/CLIENT_SUPPORT.md for the source of each).
 */
export function clientSetups(context) {
  const { root, home, env } = context;
  const has = (command) =>
    commandExists(command, { env, platform: context.platform });
  const xdg = configHome(context);
  const mcpEntry = (relative, key = 'mcpServers') =>
    shippedJson(root, relative)[key][SERVER];
  const codexHome = env.CODEX_HOME || join(home, '.codex');
  const copilotHome = env.COPILOT_HOME || join(home, '.copilot');
  const clineHome = env.CLINE_DIR || join(home, '.cline');
  const gemini = join(home, '.gemini');
  // Under --check nothing is written, so Gemini's block is "there" when this
  // same run plans to write it: otherwise the report would differ from a run.
  const geminiConfigured = () =>
    (read(join(gemini, 'GEMINI.md')) ?? '').includes(GUIDANCE_BEGIN) ||
    (context.check && context.configured.has('gemini'));

  return [
    {
      id: 'codex',
      name: 'Codex',
      detect: () => has('codex') || existsSync(codexHome),
      skip: () =>
        codexPluginEnabled(join(codexHome, 'config.toml'))
          ? 'the Codex plugin already supplies the server and hooks'
          : null,
      steps: () => {
        // CODEX_HOME moves everything, the hook scripts included; the shipped
        // commands name $HOME/.codex, which is the default.
        const dest = join(codexHome, 'hooks');
        const source = 'src/integrations/codex/hooks';
        const events = env.CODEX_HOME
          ? mapStrings(
              shippedJson(root, 'codex/hooks/hooks.json').hooks,
              (text) =>
                text
                  .replaceAll('$HOME/.codex/', `${slash(codexHome)}/`)
                  .replaceAll('$env:USERPROFILE\\.codex\\', `${codexHome}\\`)
            )
          : shippedJson(root, 'codex/hooks/hooks.json').hooks;
        return [
          {
            kind: 'toml-server',
            file: join(codexHome, 'config.toml'),
            value: TOML.parse(shipped(root, 'codex/config.toml')).mcp_servers[
              SERVER
            ],
          },
          {
            kind: 'guidance',
            file: join(codexHome, 'AGENTS.md'),
            text: shipped(root, 'AGENTS.md'),
          },
          { kind: 'hooks', client: 'codex', dest },
          {
            kind: 'hook-events',
            file: join(codexHome, 'hooks.json'),
            events,
            owns: ownedBy(dest, entryScripts(root, source)),
          },
        ];
      },
    },
    {
      id: 'copilot',
      name: 'GitHub Copilot CLI',
      detect: () => has('copilot') || existsSync(copilotHome),
      steps: () => {
        const dest = join(copilotHome, 'hooks', SERVER);
        const absolute = (text) =>
          text.replace(
            /node \.github\/hooks\/([\w.-]+\.mjs)/g,
            `node "${slash(dest)}/$1"`
          );
        return [
          {
            kind: 'json',
            file: join(copilotHome, 'mcp-config.json'),
            path: ['mcpServers', SERVER],
            value: mcpEntry('copilot/mcp-config.json'),
          },
          {
            kind: 'guidance',
            file: join(copilotHome, 'copilot-instructions.md'),
            text: shipped(root, 'AGENTS.md'),
          },
          {
            kind: 'hooks',
            client: 'copilot',
            dest,
            // The repository manifest names project paths; the user-level one
            // is written beside this directory instead.
            rewrite: (name, text) => (name.endsWith('.json') ? null : text),
          },
          {
            kind: 'file',
            file: join(copilotHome, 'hooks', `${SERVER}.json`),
            text: `${JSON.stringify(
              mapStrings(
                shippedJson(root, 'copilot/.github/hooks/token-optimizer.json'),
                absolute
              ),
              null,
              2
            )}\n`,
            // Any version of this manifest runs our scripts from our directory.
            ours: (text) => text.includes(`/hooks/${SERVER}/`),
          },
        ];
      },
    },
    {
      id: 'gemini',
      name: 'Gemini CLI',
      detect: () =>
        has('gemini') ||
        existsSync(join(gemini, 'settings.json')) ||
        existsSync(join(gemini, 'extensions')),
      skip: () =>
        existsSync(join(gemini, 'extensions', SERVER))
          ? 'the token-optimizer Gemini extension already supplies the server and hooks'
          : null,
      steps: () => {
        const dest = join(gemini, SERVER, 'hooks');
        const absolute = (text) =>
          text.replaceAll('${extensionPath}${/}hooks${/}', `${slash(dest)}/`);
        return [
          {
            kind: 'json',
            file: join(gemini, 'settings.json'),
            path: ['mcpServers', SERVER],
            value: mcpEntry('gemini/gemini-extension.json'),
          },
          {
            kind: 'guidance',
            file: join(gemini, 'GEMINI.md'),
            text: shipped(root, 'gemini/GEMINI.md'),
          },
          { kind: 'hooks', client: 'gemini', dest },
          {
            kind: 'hook-events',
            file: join(gemini, 'settings.json'),
            events: mapStrings(
              shippedJson(root, 'gemini/hooks/hooks.json').hooks,
              absolute
            ),
            owns: ownedBy(
              dest,
              entryScripts(root, 'src/integrations/gemini/hooks')
            ),
          },
        ];
      },
    },
    {
      id: 'antigravity',
      name: 'Antigravity CLI',
      detect: () =>
        has('agy') ||
        existsSync(join(gemini, 'config')) ||
        existsSync(join(gemini, 'antigravity-cli')),
      steps: () => {
        const dest = join(gemini, 'config', SERVER, 'hooks');
        const template = shippedJson(root, 'antigravity/hooks/hooks.json')[
          SERVER
        ];
        const rules = join(gemini, 'config', 'rules', `${SERVER}.md`);
        return [
          {
            kind: 'json',
            file: join(gemini, 'config', 'mcp_config.json'),
            path: ['mcpServers', SERVER],
            value: mcpEntry('antigravity/mcp_config.json'),
          },
          // Antigravity also loads ~/.gemini/GEMINI.md, so when Gemini CLI's
          // guidance is already there a second copy would only be paid for twice.
          geminiConfigured()
            ? {
                kind: 'remove',
                file: rules,
                text: shipped(root, 'antigravity/GEMINI.md'),
              }
            : {
                kind: 'file',
                file: rules,
                text: shipped(root, 'antigravity/GEMINI.md'),
              },
          { kind: 'hooks', client: 'antigravity', dest },
          {
            kind: 'json',
            file: join(gemini, 'config', 'hooks.json'),
            path: [SERVER],
            value: mapStrings(template, (text) =>
              text.replaceAll('__HOOKS_DIR__', slash(dest))
            ),
          },
        ];
      },
    },
    {
      id: 'qwen',
      name: 'Qwen Code',
      detect: () => has('qwen') || existsSync(join(home, '.qwen')),
      steps: () => {
        const dest = join(home, '.qwen', 'hooks', SERVER);
        const absolute = (text) =>
          text.replaceAll(
            `$QWEN_PROJECT_DIR/.qwen/hooks/${SERVER}`,
            slash(dest)
          );
        return [
          {
            kind: 'json',
            file: join(home, '.qwen', 'settings.json'),
            path: ['mcpServers', SERVER],
            value: mcpEntry('gemini/gemini-extension.json'),
          },
          {
            kind: 'guidance',
            file: join(home, '.qwen', 'QWEN.md'),
            text: shipped(root, 'AGENTS.md'),
          },
          { kind: 'hooks', client: 'qwen', dest },
          {
            kind: 'hook-events',
            file: join(home, '.qwen', 'settings.json'),
            events: mapStrings(
              shippedJson(root, 'qwen/hooks/hooks.json').hooks,
              absolute
            ),
            owns: ownedBy(
              dest,
              entryScripts(root, 'src/integrations/qwen/hooks')
            ),
          },
        ];
      },
    },
    {
      id: 'cursor',
      name: 'Cursor',
      detect: () => has('cursor-agent') || existsSync(join(home, '.cursor')),
      steps: () => {
        // User hooks run from ~/.cursor; the path is absolute anyway, so it
        // does not depend on that.
        const dest = join(home, '.cursor', 'hooks', SERVER);
        const absolute = (text) =>
          text.replace(
            /node \.cursor\/hooks\/token-optimizer\/([\w.-]+\.mjs)/g,
            `node "${slash(dest)}/$1"`
          );
        return [
          {
            kind: 'json',
            file: join(home, '.cursor', 'mcp.json'),
            path: ['mcpServers', SERVER],
            value: mcpEntry('cursor/mcp.json'),
          },
          { kind: 'hooks', client: 'cursor', dest },
          {
            kind: 'hook-events',
            file: join(home, '.cursor', 'hooks.json'),
            version: 1,
            events: mapStrings(
              shippedJson(root, 'cursor/hooks.json').hooks,
              absolute
            ),
            owns: ownedBy(
              dest,
              entryScripts(root, 'src/integrations/cursor/hooks')
            ),
          },
        ];
      },
    },
    {
      id: 'windsurf',
      name: 'Windsurf',
      detect: () => existsSync(join(home, '.codeium', 'windsurf')),
      steps: () => {
        const base = join(home, '.codeium', 'windsurf');
        const dest = join(base, 'hooks', SERVER);
        const absolute = (text) =>
          text.replace(
            /node \.windsurf\/hooks\/token-optimizer\/([\w.-]+\.mjs)/g,
            `node "${slash(dest)}/$1"`
          );
        return [
          {
            kind: 'json',
            file: join(base, 'mcp_config.json'),
            path: ['mcpServers', SERVER],
            value: mcpEntry('windsurf/mcp_config.json'),
          },
          {
            kind: 'guidance',
            file: join(base, 'memories', 'global_rules.md'),
            text: shipped(root, 'windsurf/token-optimizer.md'),
          },
          { kind: 'hooks', client: 'windsurf', dest },
          {
            kind: 'hook-events',
            file: join(base, 'hooks.json'),
            events: mapStrings(
              shippedJson(root, 'windsurf/hooks.json').hooks,
              absolute
            ),
            owns: ownedBy(
              dest,
              entryScripts(root, 'src/integrations/windsurf/hooks')
            ),
          },
        ];
      },
    },
    {
      id: 'cline',
      name: 'Cline',
      detect: () =>
        has('cline') ||
        existsSync(clineHome) ||
        existsSync(join(home, 'Documents', 'Cline')),
      skip: () => {
        // Cline runs one hook file per event, so a hook the user wrote is not
        // ours to replace.
        const hooks = join(clineHome, 'hooks');
        for (const name of [
          'TaskStart',
          'PreToolUse',
          'PostToolUse',
          'UserPromptSubmit',
          'TaskResume',
        ]) {
          for (const file of [name, `${name}.ps1`]) {
            const text = existsSync(join(hooks, file))
              ? readFileSync(join(hooks, file), 'utf8')
              : null;
            if (text !== null && !text.includes(SERVER)) {
              return `${join(hooks, file)} is your own hook, so Cline was left unchanged`;
            }
          }
        }
        return null;
      },
      steps: () => {
        const dest = join(clineHome, 'hooks');
        const data = env.CLINE_DATA_DIR || join(clineHome, 'data');
        return [
          {
            kind: 'json',
            file: join(data, 'settings', 'cline_mcp_settings.json'),
            path: ['mcpServers', SERVER],
            value: mcpEntry('cline/mcp.json'),
          },
          {
            kind: 'file',
            file: join(clineHome, 'rules', `${SERVER}.md`),
            text: shipped(root, 'cline/token-optimizer.md'),
          },
          {
            kind: 'hooks',
            client: 'cline',
            dest,
            executable: true,
            rewrite: (name, text) =>
              name.includes('/') || name.includes('\\') || name.endsWith('.mjs')
                ? text
                : text.replace(
                    /node \.clinerules\/hooks\/token-optimizer\/([\w.-]+\.mjs)/g,
                    `node "${slash(dest)}/${SERVER}/$1"`
                  ),
          },
        ];
      },
    },
    {
      id: 'kilo',
      name: 'Kilo',
      detect: () => has('kilo') || existsSync(join(xdg, 'kilo')),
      steps: () => {
        const base = join(xdg, 'kilo');
        const config = existsSync(join(base, 'kilo.json'))
          ? join(base, 'kilo.json')
          : join(base, 'kilo.jsonc');
        const rules = join(base, 'rules', `${SERVER}.md`);
        return [
          {
            kind: 'json',
            file: config,
            path: ['mcp', SERVER],
            value: mcpEntry('kilo/kilo.jsonc', 'mcp'),
          },
          {
            kind: 'file',
            file: rules,
            text: shipped(root, 'kilo/token-optimizer.md'),
          },
          {
            kind: 'json-list',
            file: config,
            path: ['instructions'],
            item: slash(rules),
          },
          // The plugin finds its hooks beside its own directory, so the global
          // plugin runs ~/.config/kilo/hooks/token-optimizer.
          {
            kind: 'file',
            file: join(base, 'plugin', `${SERVER}.js`),
            text: shipped(root, 'kilo/.kilo/plugin/token-optimizer.js'),
            ours: (text) => text.includes('TokenOptimizerPlugin'),
          },
          { kind: 'hooks', client: 'kilo', dest: join(base, 'hooks', SERVER) },
        ];
      },
    },
    {
      id: 'roo',
      name: 'Roo Code',
      detect: () =>
        rooSettings(context).length > 0 || existsSync(join(home, '.roo')),
      steps: () => [
        ...rooSettings(context).map((file) => ({
          kind: 'json',
          file,
          path: ['mcpServers', SERVER],
          value: mcpEntry('roo/mcp.json'),
        })),
        {
          kind: 'file',
          file: join(home, '.roo', 'rules', `${SERVER}.md`),
          text: shipped(root, 'roo/token-optimizer.md'),
        },
      ],
    },
    {
      id: 'zed',
      name: 'Zed',
      detect: () => has('zed') || existsSync(dirname(zedSettings(context))),
      steps: () => [
        {
          kind: 'json',
          file: zedSettings(context),
          path: ['context_servers', SERVER],
          value: mcpEntry('zed/settings.json', 'context_servers'),
        },
      ],
    },
    {
      id: 'amp',
      name: 'Amp',
      detect: () => has('amp') || existsSync(join(xdg, 'amp')),
      steps: () => [
        {
          kind: 'json',
          file: join(xdg, 'amp', 'settings.json'),
          path: ['amp.mcpServers', SERVER],
          value: mcpEntry('amp/settings.json', 'amp.mcpServers'),
        },
        {
          kind: 'guidance',
          file: join(xdg, 'amp', 'AGENTS.md'),
          text: shipped(root, 'amp/AGENTS.md'),
        },
      ],
    },
    {
      id: 'continue',
      name: 'Continue',
      detect: () => existsSync(join(home, '.continue')),
      steps: () => [
        {
          kind: 'yaml-servers',
          file: join(home, '.continue', 'config.yaml'),
          value: YAML.parse(
            shipped(root, 'continue/config.yaml')
          ).mcpServers.find((server) => server.name === SERVER),
          rule: shipped(root, 'continue/token-optimizer.md'),
        },
      ],
    },
    {
      id: 'crush',
      name: 'Crush',
      detect: () => has('crush') || existsSync(join(xdg, 'crush')),
      skip: () =>
        existsSync(join(xdg, 'crush', 'crushrc'))
          ? `${join(xdg, 'crush', 'crushrc')} is the current config format, which this does not edit; add the server with \`mcp add ${SERVER} --command npx --args -y --args @ooples/token-optimizer-mcp@latest\``
          : null,
      steps: () => [
        {
          kind: 'json',
          file: join(xdg, 'crush', 'crush.json'),
          path: ['mcp', SERVER],
          value: mcpEntry('crush/crush.json', 'mcp'),
        },
        {
          kind: 'guidance',
          file: join(xdg, 'crush', 'CRUSH.md'),
          text: shipped(root, 'crush/AGENTS.md'),
        },
      ],
    },
    {
      id: 'droid',
      name: 'Factory Droid',
      detect: () => has('droid') || existsSync(join(home, '.factory')),
      steps: () => [
        {
          kind: 'json',
          file: join(home, '.factory', 'mcp.json'),
          path: ['mcpServers', SERVER],
          value: mcpEntry('droid/mcp.json'),
        },
        {
          kind: 'guidance',
          file: join(home, '.factory', 'AGENTS.md'),
          text: shipped(root, 'droid/AGENTS.md'),
        },
      ],
    },
  ];
}

function rooSettings(context) {
  return editorUserDirectories(context)
    .map((user) => join(user, 'globalStorage', 'rooveterinaryinc.roo-cline'))
    .filter((extension) => existsSync(extension))
    .map((extension) => join(extension, 'settings', 'mcp_settings.json'));
}

function zedSettings(context) {
  return context.platform === 'win32'
    ? join(
        context.env.APPDATA || join(context.home, 'AppData', 'Roaming'),
        'Zed',
        'settings.json'
      )
    : join(configHome(context), 'zed', 'settings.json');
}

/** Writes `next` over `file` (whose current text is `current`), keeping one backup. */
function commit(file, current, next) {
  const before = existsSync(file) ? readFileSync(file) : null;
  if (before !== null && !existsSync(`${file}.before-token-optimizer`)) {
    writeFileSync(`${file}.before-token-optimizer`, before, {
      flag: 'wx',
      mode: 0o600,
    });
  }
  replaceProfile(file, before, Buffer.from(next, 'utf8'));
}

const read = (file) => (existsSync(file) ? readFileSync(file, 'utf8') : null);

/** Runs one step, returning the files it changed (or would change, under check). */
function apply(step, context) {
  const { check, root } = context;
  const write = (file, current, next) => {
    if (contentMatches(current, next)) return [];
    if (!check) commit(file, current, next);
    return [file];
  };
  switch (step.kind) {
    case 'json': {
      const current = read(step.file);
      const parsed = parseJsonc(current ?? '');
      let node = parsed;
      for (const key of step.path) node = node?.[key];
      if (JSON.stringify(node) === JSON.stringify(step.value)) return [];
      return write(
        step.file,
        current,
        setJsoncMember(current ?? '', step.path, step.value)
      );
    }
    case 'json-list': {
      const current = read(step.file);
      const list = parseJsonc(current ?? '')[step.path[0]];
      const items = Array.isArray(list) ? list : [];
      if (items.includes(step.item)) return [];
      return write(
        step.file,
        current,
        setJsoncMember(current ?? '', step.path, [...items, step.item])
      );
    }
    case 'hook-events': {
      const current = read(step.file);
      const parsed = parseJsonc(current ?? '');
      let next = current ?? '';
      if (step.version !== undefined && parsed.version === undefined) {
        next = setJsoncMember(next, ['version'], step.version);
      }
      const existing =
        parsed.hooks && typeof parsed.hooks === 'object' ? parsed.hooks : {};
      const events = new Set([
        ...Object.keys(existing),
        ...Object.keys(step.events),
      ]);
      for (const event of events) {
        // A setting that shares the object, such as `hooks.enabled`, is not
        // an event list and is not ours to touch.
        if (event in existing && !Array.isArray(existing[event])) continue;
        const kept = (existing[event] ?? []).filter(
          (entry) => !step.owns(entry)
        );
        const merged = [...kept, ...(step.events[event] ?? [])];
        if (JSON.stringify(merged) === JSON.stringify(existing[event] ?? []))
          continue;
        next = setJsoncMember(next, ['hooks', event], merged);
      }
      return write(step.file, current, next);
    }
    case 'toml-server': {
      const current = read(step.file);
      const config = current ? TOML.parse(current) : {};
      if (config.mcp_servers?.[SERVER]) return [];
      const table = TOML.stringify({
        mcp_servers: { [SERVER]: step.value },
      }).trim();
      const separator = !current ? '' : current.endsWith('\n') ? '\n' : '\n\n';
      const next = `${current ?? ''}${separator}${table}\n`;
      // An appended table is only valid when mcp_servers is not already an
      // inline table or a value; a config Codex cannot load is worse than none.
      let merged;
      try {
        merged = TOML.parse(next).mcp_servers?.[SERVER];
      } catch {
        merged = null;
      }
      if (JSON.stringify(merged) !== JSON.stringify(step.value)) {
        context.notes.push(
          `${step.file} declares mcp_servers in a form a table cannot extend; add [mcp_servers.${SERVER}] yourself`
        );
        return [];
      }
      return write(step.file, current, next);
    }
    case 'guidance': {
      const current = read(step.file);
      const merged = mergeGuidance(current, step.text);
      if (merged.refused) {
        context.notes.push(
          `${step.file} has an unterminated token-optimizer block, so it was left unchanged`
        );
        return [];
      }
      return write(step.file, current, merged.contents);
    }
    case 'file':
      return write(step.file, read(step.file), step.text);
    case 'remove': {
      // Only a file that is still exactly what we wrote; an edited one is the user's now.
      const current = read(step.file);
      if (!contentMatches(current, step.text)) return [];
      if (!check) rmSync(step.file);
      return [step.file];
    }
    case 'yaml-servers': {
      const current = read(step.file);
      const document = YAML.parseDocument(current ?? CONTINUE_SKELETON);
      const upsert = (key, value) => {
        const list = document.get(key);
        const items = list ? list.toJSON() : [];
        const at = items.findIndex((item) => item && item.name === SERVER);
        if (at !== -1 && JSON.stringify(items[at]) === JSON.stringify(value))
          return;
        if (!list) document.set(key, document.createNode([value]));
        else if (at === -1) list.add(document.createNode(value));
        else list.set(at, document.createNode(value));
      };
      upsert('mcpServers', step.value);
      upsert('rules', { name: SERVER, rule: step.rule.trim() });
      return write(step.file, current, document.toString());
    }
    case 'hooks': {
      const result = installClientHooks({
        root,
        client: step.client,
        destination: step.dest,
        check,
        rewrite: step.rewrite ?? null,
      });
      if (!check && step.executable && context.platform !== 'win32') {
        for (const name of readdirSync(step.dest)) {
          if (!name.includes('.')) chmodSync(join(step.dest, name), 0o755);
        }
      }
      return (check ? result.pending : result.written).length
        ? [step.dest]
        : [];
    }
    default:
      throw new Error(`unknown step ${step.kind}`);
  }
}

/**
 * Undoes one step, returning the files it changed (or would, without `apply`).
 *
 * The same rule as the manifest uninstall: only what is still exactly what we
 * wrote. A server entry the user has since edited, or a rules file they have
 * changed, is theirs now and is left in place.
 */
function revert(step, context) {
  const { apply: applying, root } = context;
  const write = (file, current, next) => {
    if (current === null || contentMatches(current, next)) return [];
    // A file the install created (no backup was needed) and that now holds
    // nothing goes back to not existing.
    const created = !existsSync(`${file}.before-token-optimizer`);
    let empty = !next.trim();
    try {
      const parsed = parseJsonc(next);
      empty ||= Object.keys(parsed).length === 0;
    } catch {
      // Not JSON; only a blank file counts as empty.
    }
    if (applying) {
      if (created && empty) rmSync(file);
      else replaceProfile(file, Buffer.from(current), Buffer.from(next));
    }
    return [file];
  };
  /** Deletes `path`, then each parent object that deletion left empty. */
  const prune = (text, path) => {
    let next = deleteJsoncMember(text, path);
    for (let depth = path.length - 1; depth > 0; depth -= 1) {
      let node = parseJsonc(next);
      for (const key of path.slice(0, depth)) node = node?.[key];
      if (!node || typeof node !== 'object' || Object.keys(node).length) break;
      next = deleteJsoncMember(next, path.slice(0, depth));
    }
    return next;
  };
  const removeIfOurs = (file, text, ours = null) => {
    const current = read(file);
    // This version's text, or -- for files that only we write, such as a hook
    // wrapper or plugin -- an older version's, which still carries our name.
    if (
      !contentMatches(current, text) &&
      !(current !== null && ours?.(current))
    )
      return [];
    if (applying) rmSync(file);
    return [file];
  };

  switch (step.kind) {
    case 'json': {
      const current = read(step.file);
      if (current === null) return [];
      let node = parseJsonc(current);
      for (const key of step.path) node = node?.[key];
      if (JSON.stringify(node) !== JSON.stringify(step.value)) return [];
      return write(step.file, current, prune(current, step.path));
    }
    case 'json-list': {
      const current = read(step.file);
      const list = current === null ? null : parseJsonc(current)[step.path[0]];
      if (!Array.isArray(list) || !list.includes(step.item)) return [];
      const rest = list.filter((item) => item !== step.item);
      return write(
        step.file,
        current,
        rest.length
          ? setJsoncMember(current, step.path, rest)
          : deleteJsoncMember(current, step.path)
      );
    }
    case 'hook-events': {
      const current = read(step.file);
      if (current === null) return [];
      const hooks = parseJsonc(current).hooks ?? {};
      let next = current;
      for (const [event, entries] of Object.entries(hooks)) {
        if (!Array.isArray(entries)) continue;
        const kept = entries.filter((entry) => !step.owns(entry));
        if (kept.length === entries.length) continue;
        next = kept.length
          ? setJsoncMember(next, ['hooks', event], kept)
          : prune(next, ['hooks', event]);
      }
      return write(step.file, current, next);
    }
    case 'toml-server': {
      const current = read(step.file);
      if (current === null) return [];
      const config = TOML.parse(current);
      if (
        JSON.stringify(config.mcp_servers?.[SERVER]) !==
        JSON.stringify(step.value)
      )
        return [];
      // The table we appended, verbatim; anything else is not ours to rewrite.
      const table = TOML.stringify({
        mcp_servers: { [SERVER]: step.value },
      }).trim();
      const text = normalizeEol(current);
      const at = text.lastIndexOf(table);
      if (at === -1) return [];
      const next = `${text.slice(0, at).replace(/\n+$/, '\n')}${text.slice(at + table.length).replace(/^\n+/, '')}`;
      return write(step.file, current, next.trim() ? next : '');
    }
    case 'guidance': {
      const current = read(step.file);
      const removed = removeGuidance(current);
      if (removed === null) return [];
      return write(step.file, current, removed);
    }
    case 'file':
      return removeIfOurs(step.file, step.text, step.ours);
    case 'remove':
      return [];
    case 'yaml-servers': {
      const current = read(step.file);
      if (current === null) return [];
      const document = YAML.parseDocument(current);
      for (const key of ['mcpServers', 'rules']) {
        const list = document.get(key);
        if (!list) continue;
        const items = list.toJSON();
        for (let i = items.length - 1; i >= 0; i -= 1) {
          if (items[i] && items[i].name === SERVER) list.delete(i);
        }
        if (!list.items.length) document.delete(key);
      }
      // The skeleton written for a file that did not exist is ours too.
      const rest = document.toJSON() ?? {};
      const skeleton = YAML.parse(CONTINUE_SKELETON);
      const onlySkeleton =
        JSON.stringify(rest) === JSON.stringify(skeleton) &&
        !existsSync(`${step.file}.before-token-optimizer`);
      return write(step.file, current, onlySkeleton ? '' : document.toString());
    }
    case 'hooks': {
      const result = installClientHooks({
        root,
        client: step.client,
        destination: step.dest,
        check: true,
        rewrite: step.rewrite ?? null,
      });
      const changed = new Set(
        result.pending.map((item) => item.destinationPath)
      );
      // A file in our hook layout is ours when it is this version's, or an
      // older version's: every entry, wrapper and core file names us.
      const ours = result.files.filter((file) => {
        if (!existsSync(file)) return false;
        if (!changed.has(file)) return true;
        return /token.optimizer/i.test(readFileSync(file, 'utf8'));
      });
      if (applying) {
        for (const file of ours) rmSync(file);
        // Directories this left empty, deepest first; never one still in use.
        const directories = [
          ...new Set(ours.map((file) => dirname(file))),
          step.dest,
        ].sort((a, b) => b.length - a.length);
        for (const directory of directories) {
          if (existsSync(directory) && !readdirSync(directory).length)
            rmSync(directory, { recursive: true });
        }
      }
      return ours.length ? [step.dest] : [];
    }
    default:
      throw new Error(`unknown step ${step.kind}`);
  }
}

/**
 * Removes what configureClients wrote, from every installed client. A dry run
 * unless `apply`, like the rest of the uninstall.
 */
export function unconfigureClients({
  root = ROOT,
  home = homedir(),
  env = process.env,
  platform = process.platform,
  apply: applying = false,
} = {}) {
  const context = { root, home, env, platform, apply: applying, notes: [] };
  const rows = [];
  for (const client of clientSetups(context)) {
    if (!client.detect()) continue;
    try {
      const changed = client
        .steps()
        .reverse()
        .flatMap((step) => revert(step, context));
      if (changed.length)
        rows.push({
          id: client.id,
          name: client.name,
          changed: [...new Set(changed)],
        });
    } catch (error) {
      rows.push({
        id: client.id,
        name: client.name,
        failed: error?.message || String(error),
      });
    }
  }
  return rows;
}

/** Does any file of this client already hold something of ours? */
function configuredAlready(client, context) {
  return client.steps().some((step) => {
    const text = step.file ? read(step.file) : null;
    switch (step.kind) {
      case 'json': {
        let node = text === null ? undefined : parseJsonc(text);
        for (const key of step.path) node = node?.[key];
        return node !== undefined;
      }
      case 'toml-server':
        return (
          text !== null &&
          /\[\s*mcp_servers\s*\.\s*"?token-optimizer"?\s*\]/.test(text)
        );
      case 'guidance':
        return (text ?? '').includes(GUIDANCE_BEGIN);
      case 'file':
        return text !== null;
      case 'hook-events': {
        const hooks = text === null ? {} : (parseJsonc(text).hooks ?? {});
        return Object.values(hooks).some(
          (entries) => Array.isArray(entries) && entries.some(step.owns)
        );
      }
      case 'yaml-servers':
        return (text ?? '').includes(SERVER);
      case 'hooks':
        // Our composed core, not merely a directory the user may share.
        return [join(step.dest, 'lib'), join(step.dest, SERVER, 'lib')].some(
          (lib) => existsSync(join(lib, 'adapter.mjs'))
        );
      default:
        return false;
    }
  });
}

/**
 * Configures every installed client (or the ones in `only`), returning one row
 * per client: what changed, why it was skipped, or what failed. One client's
 * failure never stops the rest.
 */
export function configureClients({
  root = ROOT,
  home = homedir(),
  env = process.env,
  platform = process.platform,
  only = null,
  check = false,
  existing = false,
} = {}) {
  const context = {
    root,
    home,
    env,
    platform,
    check,
    notes: [],
    configured: new Set(),
  };
  const rows = [];
  for (const client of clientSetups(context)) {
    if (only && !only.includes(client.id)) continue;
    if (!client.detect()) continue;
    // `existing` is the update path: refresh what a person installed, and add
    // nothing to a client they never configured or have since unconfigured.
    if (existing && !configuredAlready(client, context)) continue;
    const reason = client.skip?.() ?? null;
    if (reason) {
      rows.push({
        id: client.id,
        name: client.name,
        status: 'skipped',
        reason,
      });
      continue;
    }
    try {
      const changed = client.steps().flatMap((step) => apply(step, context));
      context.configured.add(client.id);
      rows.push({
        id: client.id,
        name: client.name,
        status: changed.length ? 'configured' : 'current',
        changed: [...new Set(changed)],
      });
    } catch (error) {
      rows.push({
        id: client.id,
        name: client.name,
        status: 'failed',
        reason: error?.message || String(error),
      });
    }
  }
  return { rows, notes: context.notes };
}

/** One line per client, for the installer and the update command to print. */
export function describe(
  { rows, notes },
  { check = false, home = homedir() } = {}
) {
  const short = (path) =>
    path.startsWith(home) ? `~${path.slice(home.length)}` : path;
  const lines = rows.map((row) => {
    switch (row.status) {
      case 'configured':
        return `${row.name}: ${check ? 'would update' : 'configured'} ${row.changed.map(short).join(', ')}`;
      case 'current':
        return `${row.name}: already configured`;
      case 'skipped':
        return `${row.name}: left unchanged -- ${row.reason}`;
      default:
        return `${row.name}: FAILED -- ${row.reason}`;
    }
  });
  if (!rows.length)
    lines.push('No other agent client was found on this machine.');
  return [...lines, ...notes];
}

/**
 * Which clients to configure, from TOKEN_OPTIMIZER_CONFIGURE_CLIENTS: unset or
 * `all` for every one found, `0`/`off` for none, or a comma-separated list.
 */
export function selection(env = process.env) {
  const value = String(env.TOKEN_OPTIMIZER_CONFIGURE_CLIENTS ?? '')
    .trim()
    .toLowerCase();
  if (!value || value === 'all') return { enabled: true, only: null };
  if (/^(0|false|no|off|none)$/.test(value))
    return { enabled: false, only: null };
  return {
    enabled: true,
    only: value
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean),
  };
}

if (isMainModule(import.meta.url)) {
  const argv = process.argv.slice(2);
  const at = argv.indexOf('--clients');
  const check = argv.includes('--check');
  const existing = argv.includes('--configured-only');
  if (at !== -1 && !argv[at + 1]) {
    console.error(
      'usage: token-optimizer-configure-clients [--check] [--configured-only] [--clients <id,...>]'
    );
    process.exit(2);
  }
  const { enabled, only } = selection();
  const chosen =
    at === -1 ? only : argv[at + 1].split(',').map((s) => s.trim());
  if (!enabled && at === -1) {
    console.log(
      'TOKEN_OPTIMIZER_CONFIGURE_CLIENTS is off; no client was configured.'
    );
    process.exit(0);
  }
  const result = configureClients({ only: chosen, check, existing });
  for (const line of describe(result, { check })) console.log(line);
  const failed = result.rows.some((row) => row.status === 'failed');
  const pending =
    check && result.rows.some((row) => row.status === 'configured');
  process.exit(failed || pending ? 1 : 0);
}
