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

import { createHash, randomBytes } from 'node:crypto';
import {
  chmodSync,
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
  writeSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { homedir } from 'node:os';
import TOML from '@iarna/toml';
import YAML from 'yaml';
import { installClientHooks } from './install-client-hooks.mjs';
import { commandExists } from './managed-clients.mjs';
import { replaceProfile } from './profile-file.mjs';
import {
  deleteJsoncMember,
  editJsoncArray,
  parseJsonc,
  setJsoncMember,
} from './lib/jsonc.mjs';
import {
  GUIDANCE_BEGIN,
  guidanceBody,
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
 * entry scripts, as a whole argument, from our hooks directory -- matched on
 * the directory's last two segments, so an entry an older version wrote is
 * still recognised and replaced rather than left to run twice. A path that
 * merely contains ours (`post-tool.mjs.backup`, `my-token-optimizer/...`) is
 * the user's, and so is one that only MENTIONS it outside what is run -- a
 * `description` naming our script does not make the user's command ours.
 */
const COMMAND_FIELDS = new Set(['command', 'bash', 'powershell']);

function ownedBy(directory, scripts) {
  const escape = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const tail = slash(directory).split('/').filter(Boolean).slice(-2).join('/');
  const pattern = new RegExp(
    `(?:^|[\\s"'/=])${escape(tail)}/(?:${scripts.map(escape).join('|')})(?=$|[\\s"'])`
  );
  /** The strings an entry executes: its command fields, at any depth. */
  const commands = (value) =>
    Array.isArray(value)
      ? value.flatMap(commands)
      : value && typeof value === 'object'
        ? Object.entries(value).flatMap(([field, inner]) =>
            typeof inner === 'string'
              ? COMMAND_FIELDS.has(field)
                ? [inner]
                : []
              : commands(inner)
          )
        : [];
  return (entry) =>
    commands(entry).some((text) =>
      pattern.test(slash(text).replace(/\/{2,}/g, '/'))
    );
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
  /**
   * For uninstall: the [file, part] pairs `client`'s record claims of `kind`
   * (optionally only those for `path`), so cleanup reaches the files setup
   * actually wrote rather than the ones this environment would choose now.
   */
  const claimed = (client, kind, path = null) =>
    Object.keys(context.record?.clients[client]?.owned ?? {})
      .filter((id) => id.startsWith(`${kind}:`))
      .map((id) => {
        const body = id.slice(kind.length + 1);
        const at = body.indexOf('#');
        return at === -1 ? [body, ''] : [body.slice(0, at), body.slice(at + 1)];
      })
      .filter(([, part]) => !path || part === JSON.stringify(path));
  // Setup targets `current`; uninstall targets every recorded `kind` file
  // whose path ends with `suffix`, wherever the config root was then.
  const recorded = (client, kind, current, suffix) =>
    context.reverting
      ? claimed(client, kind)
          .map(([file]) => file)
          .filter((file) => file.endsWith(suffix))
      : [current];
  // A plugin kept on uninstall (edited) may still run the hooks beside it, and
  // no reading of its text can say for sure that it does not -- any edit can
  // keep the same paths in another spelling. So those hooks stay for as long
  // as the plugin does.
  const pluginRuns = () => true;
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
            // A manifest that names our hook directory keeps those scripts in
            // place on uninstall for as long as it is there.
            registration: (text) => slash(text).includes(`${slash(dest)}/`),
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
        // ours to replace. Ours is a wrapper the record says we wrote, still
        // as written; naming token-optimizer does not make a file ours.
        const hooks = join(clineHome, 'hooks');
        const owned = context.record?.clients.cline?.owned ?? {};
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
            if (
              text !== null &&
              owned[key('hookfile', join(hooks, file))] !== hash(text)
            ) {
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
      id: 'opencode',
      name: 'OpenCode',
      detect: () => has('opencode') || existsSync(join(xdg, 'opencode')),
      steps: () => {
        const base = join(xdg, 'opencode');
        const active = existsSync(join(base, 'opencode.jsonc'))
          ? join(base, 'opencode.jsonc')
          : join(base, 'opencode.json');
        // As for Kilo: setup writes the config OpenCode reads now, and
        // uninstall cleans the ones the record names, wherever they are.
        const configs = context.reverting
          ? claimed('opencode', 'json', ['mcp', SERVER]).map(([file]) => file)
          : [active];
        return [
          ...configs.map((config) => ({
            kind: 'json',
            file: config,
            path: ['mcp', SERVER],
            value: mcpEntry('opencode/opencode.json', 'mcp'),
          })),
          // OpenCode reads ~/.config/opencode/AGENTS.md as global rules.
          ...recorded(
            'opencode',
            'guidance',
            join(base, 'AGENTS.md'),
            '/opencode/AGENTS.md'
          ).map((file) => ({
            kind: 'guidance',
            file,
            text: shipped(root, 'AGENTS.md'),
          })),
          // The global plugin runs the hooks beside its directory, and steps
          // aside for a project that carries its own copy.
          ...recorded(
            'opencode',
            'file',
            join(base, 'plugins', `${SERVER}.js`),
            `/opencode/plugins/${SERVER}.js`
          ).map((file) => ({
            kind: 'file',
            file,
            text: shipped(
              root,
              'opencode/.opencode/plugins/token-optimizer.js'
            ),
            registration: pluginRuns,
          })),
          {
            kind: 'hooks',
            client: 'opencode',
            dest: join(base, 'hooks', SERVER),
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
        const active = existsSync(join(base, 'kilo.json'))
          ? join(base, 'kilo.json')
          : join(base, 'kilo.jsonc');
        const rules = join(base, 'rules', `${SERVER}.md`);
        // Setup writes the config Kilo reads now; uninstall cleans the ones
        // the record names -- even after Kilo switched files, or the config
        // root moved (another XDG_CONFIG_HOME) -- still checking ownership.
        const configs = context.reverting
          ? claimed('kilo', 'json', ['mcp', SERVER]).map(([file]) => file)
          : [active];
        const lists = context.reverting
          ? claimed('kilo', 'list')
          : [[active, slash(rules)]];
        return [
          ...configs.map((config) => ({
            kind: 'json',
            file: config,
            path: ['mcp', SERVER],
            value: mcpEntry('kilo/kilo.jsonc', 'mcp'),
          })),
          ...recorded('kilo', 'file', rules, `/kilo/rules/${SERVER}.md`).map(
            (file) => ({
              kind: 'file',
              file,
              text: shipped(root, 'kilo/token-optimizer.md'),
            })
          ),
          ...lists.map(([config, item]) => ({
            kind: 'json-list',
            file: config,
            path: ['instructions'],
            item,
          })),
          // The plugin finds its hooks beside its own directory, so the global
          // plugin runs ~/.config/kilo/hooks/token-optimizer.
          ...recorded(
            'kilo',
            'file',
            join(base, 'plugin', `${SERVER}.js`),
            `/kilo/plugin/${SERVER}.js`
          ).map((file) => ({
            kind: 'file',
            file,
            text: shipped(root, 'kilo/.kilo/plugin/token-optimizer.js'),
            registration: pluginRuns,
          })),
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

/**
 * THE RECORD OF WHAT THIS WROTE, per client: a hash of every entry, file and
 * guidance block, and whether the client is configured. Ownership is decided
 * from it, never from content alone -- a user may already have the exact MCP
 * entry we would add, or edit what we added; in both cases it is theirs.
 * Uninstall removes an item only when the record names it AND it still hashes
 * to what we wrote; the update path refreshes only clients recorded active.
 */
function recordPath(home) {
  return join(home, '.token-optimizer', 'client-config.json');
}

function loadRecord(home) {
  try {
    const parsed = JSON.parse(readFileSync(recordPath(home), 'utf8'));
    return parsed && typeof parsed.clients === 'object'
      ? parsed
      : { clients: {} };
  } catch {
    return { clients: {} };
  }
}

/**
 * Publishes the record atomically: a complete temporary file, then a rename
 * over the old one, so a concurrent reader sees the old record or the new one
 * and never a truncated file it would read as "nothing configured".
 */
function saveRecord(home, record) {
  const file = recordPath(home);
  mkdirSync(dirname(file), { recursive: true });
  const temporary = `${file}.${process.pid}.tmp`;
  writeFileSync(temporary, `${JSON.stringify(record, null, 2)}\n`, {
    mode: 0o600,
  });
  renameSync(temporary, file);
}

/**
 * Runs `body` holding the record's lock, so two setups or uninstalls at once
 * never load the same record and have the last save drop the other's claims.
 * A lock left by a process that died is taken over once it is stale.
 */
function withRecordLock(home, needed, body) {
  if (!needed) return body();
  const lock = `${recordPath(home)}.lock`;
  // No lock can be taken where the record cannot be written at all: run
  // anyway, and each client fails at its first record save, before any of
  // its files is touched.
  try {
    mkdirSync(dirname(lock), { recursive: true });
  } catch {
    return body();
  }
  const deadline = Date.now() + 30_000;
  let handle = null;
  while (handle === null) {
    if (Date.now() > deadline)
      throw new Error(
        existsSync(`${lock}.takeover`)
          ? `${lock}.takeover was left by a setup that stopped; once no setup or uninstall is running, delete it and ${lock}, then run this again`
          : `${lock} is held by another setup or uninstall; run this again when it finishes (if none is running, delete ${lock})`
      );
    try {
      handle = openSync(lock, 'wx', 0o600);
      break;
    } catch (error) {
      // Only an existing lock is contention; anything else is the record
      // directory refusing writes, handled as above.
      if (error?.code !== 'EEXIST') return body();
    }
    let observed = null;
    try {
      observed = readFileSync(lock, 'utf8');
    } catch {
      // Released between the open and the read: try again at once.
      continue;
    }
    // Only a lock whose holder is provably gone is taken over -- never one
    // that is merely old, which a slow or paused holder may still be using.
    if (abandoned(observed)) takeOverStaleLock(lock, observed);
    else pause(100);
  }
  const token = `${process.pid}:${randomBytes(8).toString('hex')}`;
  try {
    writeSync(handle, token);
  } catch {
    // An unwritable token only weakens the takeover check, never the lock.
  }
  try {
    return body();
  } finally {
    closeSync(handle);
    // Never release a lock some other process now holds.
    let held = null;
    try {
      held = readFileSync(lock, 'utf8');
    } catch {
      // Already gone.
    }
    if (held === token) rmSync(lock, { force: true });
  }
}

/** withRecordLock, exported for the multi-process lock test. */
export const withRecordLockForTests = (home, body) =>
  withRecordLock(home, true, body);

/**
 * Whether the lock's holder is provably gone: its token names a process
 * (`pid:random`) that no longer exists on this machine. A lock without a
 * readable token -- its holder died between creating and writing it -- is
 * never judged abandoned; the wait then ends with an error asking for manual
 * cleanup, which fails closed instead of risking two writers.
 */
function abandoned(token) {
  const pid = Number(/^(\d+):/.exec(token ?? '')?.[1]);
  if (!Number.isInteger(pid) || pid <= 0) return false;
  if (pid === process.pid) return false;
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    // EPERM: it exists, under another user.
    return error?.code === 'ESRCH';
  }
}

const pause = (ms) =>
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

/**
 * Removes a stale lock only if it is still the one the caller saw. Two
 * processes can both find the same stale lock; without this, the slower one
 * would delete the lock the faster one had just taken and both would write
 * the record. Removal is serialized by a short-lived `.takeover` lock, and
 * under it the lock's token is re-read: a changed token means someone already
 * took over, so the lock is left alone.
 *
 * Exported for tests.
 */
export function takeOverStaleLock(lock, observed) {
  const takeover = `${lock}.takeover`;
  let handle;
  try {
    handle = openSync(takeover, 'wx', 0o600);
  } catch (error) {
    // Another process is taking over. A takeover file is never removed by
    // anyone but its holder: deciding it is abandoned and deleting it would
    // race exactly like the stale lock it guards. One left by a process that
    // died in that microsecond window ends the wait with an error naming it.
    if (error?.code === 'EEXIST') pause(20);
    return;
  }
  try {
    let current = null;
    try {
      current = readFileSync(lock, 'utf8');
    } catch {
      return;
    }
    if (current === observed && abandoned(current))
      rmSync(lock, { force: true });
  } finally {
    closeSync(handle);
    rmSync(takeover, { force: true });
  }
}

/** saveRecord for a `finally`: a failure is reported, never thrown past it. */
function trySave(home, record, notes, save = saveRecord) {
  try {
    save(home, record);
  } catch (error) {
    notes.push(
      `${recordPath(home)}: could not be saved (${error?.message || error}); run this again once it is writable`
    );
  }
}

const hash = (value) =>
  createHash('sha256')
    .update(
      typeof value === 'string' ? normalizeEol(value) : JSON.stringify(value)
    )
    .digest('hex');

/** The record key for one owned item. */
const key = (kind, file, part = '') =>
  `${kind}:${slash(file)}${part ? `#${part}` : ''}`;

/** The record's digest for one hook entry, scoped to its event. */
const entryDigest = (event, entry) => `${event}:${hash(entry)}`;

/**
 * Which of `entries` setup wrote, as one boolean per entry. Each recorded
 * digest accounts for one occurrence: a user's exact copy of an entry we
 * wrote is the user's, and one record never authorizes changing two.
 */
function ownedEntries(step, event, entries, recorded) {
  const left = new Map();
  for (const digest of recorded) left.set(digest, (left.get(digest) ?? 0) + 1);
  return entries.map((entry) => {
    if (!step.owns(entry)) return false;
    const digest = entryDigest(event, entry);
    if (!left.get(digest)) return false;
    left.set(digest, left.get(digest) - 1);
    return true;
  });
}

/**
 * Will a registration still run the hook scripts once uninstall is done? The
 * runtime must stay until nothing references it.
 *
 * Applied, this looks at what is actually there: the runtime is cleaned up
 * last, so a registration whose removal failed still counts. A dry run looks
 * at the plan: registrations uninstall would keep -- an entry or manifest of
 * ours edited since, or one it never wrote.
 */
function keptRegistrations(steps, owned, applying) {
  return steps.some((step) => {
    const text =
      step.registration || step.kind === 'hook-events' ? read(step.file) : null;
    if (text === null) return false;
    if (step.kind === 'file') {
      // A standalone manifest (Copilot's) that names our hook directory.
      if (!step.registration(text)) return false;
      return applying || owned[key('file', step.file)] !== hash(text);
    }
    const recorded = Array.isArray(owned[key('hooks', step.file)])
      ? owned[key('hooks', step.file)]
      : [];
    let hooks;
    try {
      hooks = parseJsonc(text).hooks ?? {};
    } catch {
      // Unreadable: whatever it registers is unknown, so keep the runtime.
      return true;
    }
    return Object.entries(hooks).some(([event, entries]) => {
      if (!Array.isArray(entries)) return false;
      const mine = ownedEntries(step, event, entries, recorded);
      return entries.some(
        (entry, at) => step.owns(entry) && (applying || !mine[at])
      );
    });
  });
}

/**
 * Writes `next` over `file`, keeping one backup. `current` is the text the
 * edit was built from: the write is refused if the file has changed since,
 * so an editor's save in between is never overwritten with a stale edit.
 */
function commit(file, current, next, ours = false) {
  const before = current === null ? null : Buffer.from(current, 'utf8');
  if (
    before !== null &&
    !ours &&
    !existsSync(`${file}.before-token-optimizer`)
  ) {
    writeFileSync(`${file}.before-token-optimizer`, before, {
      flag: 'wx',
      mode: 0o600,
    });
  }
  replaceProfile(file, before, Buffer.from(next, 'utf8'));
}

const read = (file) => (existsSync(file) ? readFileSync(file, 'utf8') : null);

function valueAt(text, path) {
  let node = text === null ? undefined : parseJsonc(text);
  for (const part of path) node = node?.[part];
  return node;
}

/**
 * Runs one step, returning the files it changed (or would change, under check).
 *
 * CLAIMS ARE PUBLISHED BEFORE THE WRITE THEY DESCRIBE. The record is saved with
 * a write's claims first, so nothing setup puts on disk is ever unrecorded --
 * a retry would find it identical and could not tell it was ours. If the write
 * then fails, the claims are rolled back; if the record cannot be saved, the
 * write is not made.
 */
function apply(step, context) {
  const { check, root, owned } = context;
  /** Sets `claims` ([id, value] pairs), returning how to undo that. */
  const claim = (claims) => {
    const before = claims.map(([id]) => [id, owned[id]]);
    for (const [id, value] of claims) owned[id] = value;
    return () => {
      for (const [id, value] of before) {
        if (value === undefined) delete owned[id];
        else owned[id] = value;
      }
    };
  };
  /** Writes `next` over `file`, claiming `claims` for it. */
  const write = (file, current, next, claims = []) => {
    const changes = contentMatches(current, next) ? [] : [file];
    if (check || !changes.length) {
      claim(claims);
      return changes;
    }
    const created = key('created', file);
    // A file setup created has nothing of the user's to back up, and a
    // backup of it would hide that it was ours to delete on uninstall.
    const ours = Boolean(owned[created]);
    const undo = claim(current === null ? [...claims, [created, '1']] : claims);
    try {
      context.persist();
      commit(file, current, next, ours);
    } catch (error) {
      undo();
      context.tryPersist();
      throw error;
    }
    return changes;
  };
  const preserve = (file, why) => {
    context.notes.push(`${file}: ${why}, so it was left as you have it`);
    return [];
  };

  switch (step.kind) {
    case 'json': {
      const current = read(step.file);
      const id = key('json', step.file, JSON.stringify(step.path));
      const existing = valueAt(current, step.path);
      if (JSON.stringify(existing) === JSON.stringify(step.value)) {
        // Already there: ours only if what we recorded is what is there. A
        // claim on another value means the user edited our entry into this
        // one -- it is theirs now, and uninstall must leave it.
        if (owned[id] && owned[id] !== hash(step.value)) delete owned[id];
        return [];
      }
      // An entry setup did not write, or wrote and the user has since
      // changed, is theirs: it is never replaced, so never lost on uninstall.
      if (existing !== undefined && owned[id] !== hash(existing)) {
        return preserve(
          step.file,
          `its ${step.path.join('.')} entry is not the one setup wrote`
        );
      }
      return write(
        step.file,
        current,
        setJsoncMember(current ?? '', step.path, step.value),
        [[id, hash(step.value)]]
      );
    }
    case 'json-list': {
      const current = read(step.file);
      const list = valueAt(current, step.path);
      const items = Array.isArray(list) ? list : [];
      const id = key('list', step.file, step.item);
      if (items.includes(step.item)) return [];
      return write(
        step.file,
        current,
        Array.isArray(list)
          ? editJsoncArray(current, step.path, () => true, [step.item])
          : setJsoncMember(current ?? '', step.path, [step.item]),
        [[id, '1']]
      );
    }
    case 'hook-events': {
      const current = read(step.file);
      const parsed = parseJsonc(current ?? '');
      const id = key('hooks', step.file);
      const recorded = Array.isArray(owned[id]) ? owned[id] : [];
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
      const written = [];
      for (const event of events) {
        // A setting that shares the object, such as `hooks.enabled`, is not
        // an event list and is not ours to touch.
        if (event in existing && !Array.isArray(existing[event])) continue;
        const entries = existing[event] ?? [];
        // Ours to replace: an entry setup wrote, still exactly as written.
        const mine = ownedEntries(step, event, entries, recorded);
        // One that runs our script but is not that is the user's -- edited,
        // or added by hand -- and adding ours beside it would run it twice.
        if (entries.some((entry, at) => step.owns(entry) && !mine[at])) {
          preserve(step.file, `its ${event} hook runs token-optimizer already`);
          // The claims on this event's untouched entries still stand.
          written.push(
            ...recorded.filter((digest) => digest.startsWith(`${event}:`))
          );
          continue;
        }
        const ours = step.events[event] ?? [];
        written.push(...ours.map((entry) => entryDigest(event, entry)));
        const kept = entries.filter((_, at) => !mine[at]);
        if (JSON.stringify([...kept, ...ours]) === JSON.stringify(entries))
          continue;
        // In place, so the user's own entries and comments stay as written.
        next = Array.isArray(existing[event])
          ? editJsoncArray(next, ['hooks', event], (_, at) => !mine[at], ours)
          : setJsoncMember(next, ['hooks', event], ours);
      }
      return write(step.file, current, next, [[id, written]]);
    }
    case 'toml-server': {
      const current = read(step.file);
      const config = current ? TOML.parse(current) : {};
      const id = key('toml', step.file);
      if (config.mcp_servers?.[SERVER]) {
        if (owned[id] && hash(config.mcp_servers[SERVER]) !== owned[id])
          delete owned[id];
        return [];
      }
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
      return write(step.file, current, next, [[id, hash(merged)]]);
    }
    case 'guidance': {
      const current = read(step.file);
      const id = key('guidance', step.file);
      const body = guidanceBody(current);
      if (
        body !== null &&
        body !== step.text.trim() &&
        owned[id] !== hash(body)
      ) {
        return preserve(
          step.file,
          'the token-optimizer guidance there has been edited'
        );
      }
      const merged = mergeGuidance(current, step.text);
      if (merged.refused) {
        context.notes.push(
          `${step.file} has an unterminated token-optimizer block, so it was left unchanged`
        );
        return [];
      }
      if (body !== null && !owned[id] && body === step.text.trim()) return [];
      return write(step.file, current, merged.contents, [
        [id, hash(step.text.trim())],
      ]);
    }
    case 'file': {
      const current = read(step.file);
      const id = key('file', step.file);
      if (current !== null && owned[id] !== hash(current)) {
        // Identical but unrecorded is the user's copy; leave it unclaimed.
        if (contentMatches(current, step.text)) return [];
        return preserve(step.file, 'it differs from what was installed');
      }
      return write(step.file, current, step.text, [[id, hash(step.text)]]);
    }
    case 'remove': {
      const id = key('file', step.file);
      const current = read(step.file);
      if (current === null || owned[id] !== hash(current)) return [];
      if (!check) {
        rmSync(step.file);
        delete owned[id];
      }
      return [step.file];
    }
    case 'yaml-servers': {
      const current = read(step.file);
      const document = YAML.parseDocument(current ?? CONTINUE_SKELETON);
      const claims = [];
      const upsert = (list, value) => {
        const id = key('yaml', step.file, list);
        const node = document.get(list);
        const items = node ? node.toJSON() : [];
        const at = items.findIndex((item) => item && item.name === SERVER);
        if (at !== -1 && JSON.stringify(items[at]) === JSON.stringify(value)) {
          // As for JSON: a claim on another value is the user's edit.
          if (owned[id] && owned[id] !== hash(value)) delete owned[id];
          return;
        }
        if (at !== -1 && owned[id] !== hash(items[at])) {
          preserve(step.file, `its ${list} entry is not the one setup wrote`);
          return;
        }
        if (!node) document.set(list, document.createNode([value]));
        else if (at === -1) node.add(document.createNode(value));
        else node.set(at, document.createNode(value));
        claims.push([id, hash(value)]);
      };
      upsert('mcpServers', step.value);
      upsert('rules', { name: SERVER, rule: step.rule.trim() });
      if (!claims.length) return [];
      return write(step.file, current, document.toString(), claims);
    }
    case 'hooks': {
      // Only our own extensionless wrappers are ever made executable.
      const wrapper = (file) =>
        step.executable &&
        context.platform !== 'win32' &&
        !/\.[^\\/]+$/.test(file);
      let undo = null;
      let result;
      try {
        result = installClientHooks({
          root,
          client: step.client,
          destination: step.dest,
          check,
          rewrite: step.rewrite ?? null,
          // A file that differs is replaced only when it is still what setup
          // wrote; one the user edited, or put there themselves, is kept.
          mayReplace: (file, text) =>
            owned[key('hookfile', file)] === hash(text),
          // Claimed and published before each write, as for every other step.
          // An identical file setup did not write is never claimed.
          onWriting: (file, contents) => {
            undo = claim([[key('hookfile', file), hash(contents)]]);
            context.persist();
          },
          onWritten: (file) => {
            undo = null;
            if (wrapper(file)) chmodSync(file, 0o755);
          },
        });
      } catch (error) {
        undo?.();
        context.tryPersist?.();
        throw error;
      }
      for (const file of result.kept) preserve(file, 'it was edited');
      // A wrapper whose contents are current can still have lost its execute
      // bit (a failed chmod, a copy that dropped it): repaired either way.
      const repaired = result.files.filter((file) => {
        if (!wrapper(file) || !existsSync(file)) return false;
        if (owned[key('hookfile', file)] !== hash(readFileSync(file, 'utf8')))
          return false;
        // Execute bits exist only on a POSIX filesystem; Windows reports none.
        if (process.platform === 'win32') return false;
        if ((statSync(file).mode & 0o111) === 0o111) return false;
        if (!check) chmodSync(file, 0o755);
        return true;
      });
      return (check ? result.pending : result.written).length || repaired.length
        ? [step.dest]
        : [];
    }
    default:
      throw new Error(`unknown step ${step.kind}`);
  }
}

/**
 * Undoes one step, returning the files it changed (or would, without `apply`).
 * Only what the record says we wrote AND that still hashes to it; everything
 * else is the user's, and a kept item is named in the notes. A key is released
 * only after its removal succeeded, so a refused write is retried next time.
 */
function revert(step, context) {
  const { apply: applying, owned } = context;
  const keep = (file, why) => {
    context.notes.push(`${file}: kept, ${why}`);
    return [];
  };
  const write = (file, current, next, skeleton = {}) => {
    if (current === null || contentMatches(current, next)) return [];
    // A file the install created and that now holds nothing -- or only the
    // members setup put there to make it valid, with the values it gave them,
    // such as `version: 1` -- goes back to not existing. A member the user
    // changed (`version: 2`) keeps the file.
    const createdId = key('created', file);
    const created =
      Boolean(owned[createdId]) ||
      !existsSync(`${file}.before-token-optimizer`);
    let empty = !next.trim();
    try {
      empty ||= Object.entries(parseJsonc(next)).every(
        ([member, value]) =>
          member in skeleton &&
          JSON.stringify(value) === JSON.stringify(skeleton[member])
      );
    } catch {
      // Not JSON; only a blank file counts as empty.
    }
    if (applying) {
      if (created && empty) {
        rmSync(file);
        delete owned[createdId];
      } else
        replaceProfile(
          file,
          Buffer.from(current, 'utf8'),
          Buffer.from(next, 'utf8')
        );
    }
    return [file];
  };
  /** Deletes `path`, then each parent object that deletion left empty. */
  const prune = (text, path) => {
    let next = deleteJsoncMember(text, path);
    for (let depth = path.length - 1; depth > 0; depth -= 1) {
      const node = valueAt(next, path.slice(0, depth));
      if (!node || typeof node !== 'object' || Object.keys(node).length) break;
      next = deleteJsoncMember(next, path.slice(0, depth));
    }
    return next;
  };
  /** Releases `ids` once `changed` -- the removal -- has completed. */
  const done = (ids, changed) => {
    if (applying) for (const id of [].concat(ids)) delete owned[id];
    return changed;
  };

  switch (step.kind) {
    case 'json': {
      const id = key('json', step.file, JSON.stringify(step.path));
      const current = read(step.file);
      const value = valueAt(current, step.path);
      if (!owned[id]) return [];
      if (value === undefined) return done(id, []);
      if (hash(value) !== owned[id])
        return keep(step.file, `its ${step.path.join('.')} entry was edited`);
      return done(id, write(step.file, current, prune(current, step.path)));
    }
    case 'json-list': {
      const id = key('list', step.file, step.item);
      const current = read(step.file);
      const list = valueAt(current, step.path);
      if (!owned[id]) return [];
      if (!Array.isArray(list) || !list.includes(step.item))
        return done(id, []);
      const rest = list.filter((item) => item !== step.item);
      return done(
        id,
        write(
          step.file,
          current,
          rest.length
            ? editJsoncArray(current, step.path, (item) => item !== step.item)
            : prune(current, step.path)
        )
      );
    }
    case 'hook-events': {
      const id = key('hooks', step.file);
      const current = read(step.file);
      if (!Array.isArray(owned[id])) return [];
      if (current === null) return done(id, []);
      const hooks = parseJsonc(current).hooks ?? {};
      let next = current;
      for (const [event, entries] of Object.entries(hooks)) {
        if (!Array.isArray(entries)) continue;
        const mine = ownedEntries(step, event, entries, owned[id]);
        if (entries.some((entry, at) => step.owns(entry) && !mine[at]))
          keep(step.file, `its edited ${event} hook`);
        const kept = entries.filter((_, at) => !mine[at]);
        if (kept.length === entries.length) continue;
        next = kept.length
          ? editJsoncArray(next, ['hooks', event], (_, at) => !mine[at])
          : prune(next, ['hooks', event]);
      }
      return done(
        id,
        write(
          step.file,
          current,
          next,
          step.version === undefined ? {} : { version: step.version }
        )
      );
    }
    case 'toml-server': {
      const id = key('toml', step.file);
      const current = read(step.file);
      if (!owned[id]) return [];
      const server =
        current === null ? null : TOML.parse(current).mcp_servers?.[SERVER];
      if (!server) return done(id, []);
      if (hash(server) !== owned[id])
        return keep(step.file, 'its token-optimizer server was edited');
      // The table we appended, verbatim; anything else is not ours to rewrite.
      const table = TOML.stringify({
        mcp_servers: { [SERVER]: server },
      }).trim();
      const text = normalizeEol(current);
      const at = text.lastIndexOf(table);
      if (at === -1)
        return keep(step.file, 'its token-optimizer table was reformatted');
      const next = `${text.slice(0, at).replace(/\n+$/, '\n')}${text.slice(at + table.length).replace(/^\n+/, '')}`;
      return done(id, write(step.file, current, next.trim() ? next : ''));
    }
    case 'guidance': {
      const id = key('guidance', step.file);
      const current = read(step.file);
      if (!owned[id]) return [];
      const body = guidanceBody(current);
      if (body === null) return done(id, []);
      if (hash(body) !== owned[id])
        return keep(step.file, 'the token-optimizer guidance there was edited');
      return done(id, write(step.file, current, removeGuidance(current)));
    }
    // A `remove` step names a file an earlier setup may have written; it is
    // cleaned up exactly like a `file` one: only if recorded and unchanged.
    case 'file':
    case 'remove': {
      const id = key('file', step.file);
      const current = read(step.file);
      if (!owned[id]) return [];
      if (current === null) return done(id, []);
      if (hash(current) !== owned[id]) return keep(step.file, 'it was edited');
      if (applying) rmSync(step.file);
      return done(id, [step.file]);
    }
    case 'yaml-servers': {
      const current = read(step.file);
      const ids = ['mcpServers', 'rules']
        .map((list) => [list, key('yaml', step.file, list)])
        .filter(([, id]) => owned[id]);
      if (!ids.length) return [];
      if (current === null)
        return done(
          ids.map(([, id]) => id),
          []
        );
      const document = YAML.parseDocument(current);
      const released = [];
      for (const [list, id] of ids) {
        const node = document.get(list);
        const items = node ? node.toJSON() : [];
        const at = items.findIndex((item) => item && item.name === SERVER);
        if (at === -1) {
          released.push(id);
          continue;
        }
        if (hash(items[at]) !== owned[id]) {
          keep(step.file, `its token-optimizer ${list} entry was edited`);
          continue;
        }
        node.delete(at);
        if (!node.items.length) document.delete(list);
        released.push(id);
      }
      // The skeleton written for a file that did not exist is ours too.
      const onlySkeleton =
        JSON.stringify(document.toJSON() ?? {}) ===
          JSON.stringify(YAML.parse(CONTINUE_SKELETON)) &&
        !existsSync(`${step.file}.before-token-optimizer`);
      return done(
        released,
        write(step.file, current, onlySkeleton ? '' : document.toString())
      );
    }
    case 'hooks': {
      // A registration the user kept still runs these scripts; removing them
      // would leave it pointing at nothing.
      if (keptRegistrations(context.steps ?? [], owned, applying)) {
        const ids = Object.keys(owned).filter((id) =>
          id.startsWith('hookfile:')
        );
        return ids.length
          ? keep(step.dest, 'a hook registration you kept still runs it')
          : [];
      }
      // Every hook file this client's record claims, wherever setup put it --
      // not only under the directory this environment would choose now (a
      // moved XDG_CONFIG_HOME would otherwise strand the old copy).
      const removed = [];
      for (const [id, digest] of Object.entries(owned)) {
        if (!id.startsWith('hookfile:')) continue;
        const file = id.slice('hookfile:'.length);
        const current = read(file);
        if (current === null) {
          done(id, []);
          continue;
        }
        if (hash(current) !== digest) {
          keep(file, 'it was edited');
          continue;
        }
        // One at a time, each key released only once its file is gone.
        if (applying) rmSync(file);
        done(id, []);
        removed.push(file);
      }
      if (applying) {
        // Directories this left empty, deepest first; never one still in use.
        // Each file's chain stops at its hook root: the nearest directory
        // named token-optimizer, or the file's own directory (Cline's
        // wrappers sit directly in hooks/).
        const chain = (file) => {
          const dirs = [];
          let dir = dirname(file);
          const root = slash(file).includes(`/${SERVER}/`)
            ? file.slice(
                0,
                slash(file).lastIndexOf(`/${SERVER}/`) + SERVER.length + 1
              )
            : dir;
          while (slash(dir).length >= slash(root).length) {
            dirs.push(dir);
            if (slash(dir) === slash(root)) break;
            dir = dirname(dir);
          }
          return dirs;
        };
        const directories = [
          ...new Set([...removed.flatMap(chain), step.dest]),
        ].sort((a, b) => b.length - a.length);
        for (const directory of directories) {
          if (existsSync(directory) && !readdirSync(directory).length)
            rmSync(directory, { recursive: true });
        }
      }
      return removed.length ? [step.dest] : [];
    }
    default:
      throw new Error(`unknown step ${step.kind}`);
  }
}

/**
 * Removes what configureClients wrote, from every client the record names. A
 * dry run unless `apply`, like the rest of the uninstall.
 *
 * THE INTENT IS RECORDED BEFORE THE CLEANUP. A client is marked inactive as
 * soon as its uninstall starts, so a cleanup that fails halfway -- a file the
 * client cannot parse, a save in between -- is never undone by the update
 * path re-adding what was already removed. The keys of what is still there
 * stay, so running uninstall again finishes the job.
 */
export function unconfigureClients({
  root = ROOT,
  home = homedir(),
  env = process.env,
  platform = process.platform,
  apply: applying = false,
} = {}) {
  return withRecordLock(home, applying, () =>
    unconfigureLocked({ root, home, env, platform, applying })
  );
}

function unconfigureLocked({ root, home, env, platform, applying }) {
  const record = loadRecord(home);
  const notes = [];
  const rows = [];
  const context = {
    root,
    home,
    env,
    platform,
    notes,
    record,
    reverting: true,
    configured: new Set(),
  };
  for (const client of clientSetups(context)) {
    const entry = record.clients[client.id];
    if (!entry) continue;
    const owned = applying ? entry.owned : { ...entry.owned };
    try {
      if (applying) {
        entry.active = false;
        saveRecord(home, record);
      }
      // Every step is tried: one file that cannot be cleaned does not keep
      // the others in place, and its failure is still reported.
      const changed = [];
      const errors = [];
      const steps = client.steps();
      // Reverse order, with the hook runtime LAST: whether it may go depends
      // on the registrations actually left once theirs have been removed.
      const order = [...steps]
        .reverse()
        .sort((a, b) => (a.kind === 'hooks') - (b.kind === 'hooks'));
      for (const step of order) {
        try {
          changed.push(
            ...revert(step, { ...context, apply: applying, owned, steps })
          );
        } catch (error) {
          errors.push(error?.message || String(error));
        }
      }
      if (errors.length)
        rows.push({
          id: client.id,
          name: client.name,
          failed: errors.join('; '),
          // What was already removed is reported with the error.
          changed: [...new Set(changed)],
        });
      else if (changed.length)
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
    } finally {
      if (applying) {
        if (!Object.keys(entry.owned).length) delete record.clients[client.id];
        trySave(home, record, notes);
      }
    }
  }
  return Object.assign(rows, { notes });
}

/**
 * Configures every installed client (or the ones in `only`), returning one row
 * per client: what changed, why it was skipped, or what failed. One client's
 * failure never stops the rest.
 *
 * `existing` is the update path: it refreshes only clients the record shows
 * as configured, and adds nothing to a client nobody configured or that was
 * since unconfigured.
 *
 * What each step wrote is recorded even when a later step fails, so uninstall
 * can still remove it; the client is marked active only when all succeeded.
 */
export function configureClients({
  root = ROOT,
  home = homedir(),
  env = process.env,
  platform = process.platform,
  only = null,
  check = false,
  existing = false,
  // How the record is saved; tests substitute one that fails on cue.
  save = saveRecord,
} = {}) {
  return withRecordLock(home, !check, () =>
    configureLocked({ root, home, env, platform, only, check, existing, save })
  );
}

function configureLocked({
  root,
  home,
  env,
  platform,
  only,
  check,
  existing,
  save,
}) {
  const record = loadRecord(home);
  const notes = [];
  const context = {
    root,
    home,
    env,
    platform,
    check,
    notes,
    record,
    configured: new Set(),
    persist: () => {
      if (!check) save(home, record);
    },
    tryPersist: () => {
      if (!check) trySave(home, record, notes, save);
    },
  };
  const rows = [];
  for (const client of clientSetups(context)) {
    if (only && !only.includes(client.id)) continue;
    if (existing && !record.clients[client.id]?.active) continue;
    const entry = record.clients[client.id] ?? { active: false, owned: {} };
    const owned = check ? { ...entry.owned } : entry.owned;
    try {
      if (!client.detect()) continue;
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
      if (!check) {
        record.clients[client.id] = entry;
        // Published BEFORE any client file changes: a record that cannot be
        // saved fails the client here, rather than after writes nothing
        // remembers -- which a retry would then find identical and leave
        // unclaimed, and uninstall could never remove.
        save(home, record);
      }
      const changed = [];
      for (const step of client.steps()) {
        changed.push(...apply(step, { ...context, owned }));
      }
      context.configured.add(client.id);
      if (!check) {
        entry.active = true;
        // Not configured until the record says so: a failed save fails the
        // client (its claims were already published with each write).
        try {
          save(home, record);
        } catch (error) {
          entry.active = false;
          throw error;
        }
      }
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
    } finally {
      if (!check && record.clients[client.id] === entry) {
        if (!entry.active && !Object.keys(entry.owned).length)
          delete record.clients[client.id];
        trySave(home, record, context.notes, save);
      }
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
