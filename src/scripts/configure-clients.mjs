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

import { createHash } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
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
 * the user's.
 */
function ownedBy(directory, scripts) {
  const escape = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const tail = slash(directory).split('/').filter(Boolean).slice(-2).join('/');
  const pattern = new RegExp(
    `(?:^|[\\s"'/=])${escape(tail)}/(?:${scripts.map(escape).join('|')})(?=$|[\\s"'])`
  );
  const strings = (value) =>
    typeof value === 'string'
      ? [value]
      : value && typeof value === 'object'
        ? Object.values(value).flatMap(strings)
        : [];
  return (entry) =>
    strings(entry).some((text) =>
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

function saveRecord(home, record) {
  const file = recordPath(home);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, `${JSON.stringify(record, null, 2)}\n`, { mode: 0o600 });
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

/**
 * Writes `next` over `file`, keeping one backup. `current` is the text the
 * edit was built from: the write is refused if the file has changed since,
 * so an editor's save in between is never overwritten with a stale edit.
 */
function commit(file, current, next) {
  const before = current === null ? null : Buffer.from(current, 'utf8');
  if (before !== null && !existsSync(`${file}.before-token-optimizer`)) {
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

/** Runs one step, returning the files it changed (or would change, under check). */
function apply(step, context) {
  const { check, root, owned } = context;
  const write = (file, current, next) => {
    if (contentMatches(current, next)) return [];
    if (!check) commit(file, current, next);
    return [file];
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
        // Already there: ours only if we recorded writing it.
        if (owned[id]) owned[id] = hash(step.value);
        return [];
      }
      // An entry we wrote and the user has since changed is theirs now.
      if (existing !== undefined && owned[id] && owned[id] !== hash(existing)) {
        return preserve(
          step.file,
          `its ${step.path.join('.')} entry was edited`
        );
      }
      owned[id] = hash(step.value);
      return write(
        step.file,
        current,
        setJsoncMember(current ?? '', step.path, step.value)
      );
    }
    case 'json-list': {
      const current = read(step.file);
      const list = valueAt(current, step.path);
      const items = Array.isArray(list) ? list : [];
      const id = key('list', step.file, step.item);
      if (items.includes(step.item)) return [];
      owned[id] = '1';
      return write(
        step.file,
        current,
        Array.isArray(list)
          ? editJsoncArray(current, step.path, () => true, [step.item])
          : setJsoncMember(current ?? '', step.path, [step.item])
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
        const ours = step.events[event] ?? [];
        const kept = (existing[event] ?? []).filter(
          (entry) => !step.owns(entry)
        );
        if (
          JSON.stringify([...kept, ...ours]) ===
          JSON.stringify(existing[event] ?? [])
        )
          continue;
        // In place, so the user's own entries and comments stay as written.
        next = Array.isArray(existing[event])
          ? editJsoncArray(
              next,
              ['hooks', event],
              (entry) => !step.owns(entry),
              ours
            )
          : setJsoncMember(next, ['hooks', event], ours);
      }
      owned[key('hooks', step.file)] = '1';
      return write(step.file, current, next);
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
      owned[id] = hash(merged);
      return write(step.file, current, next);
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
      owned[id] = hash(step.text.trim());
      return write(step.file, current, merged.contents);
    }
    case 'file': {
      const current = read(step.file);
      const id = key('file', step.file);
      if (
        current !== null &&
        !contentMatches(current, step.text) &&
        owned[id] !== hash(current)
      ) {
        return preserve(step.file, 'it differs from what was installed');
      }
      owned[id] = hash(step.text);
      return write(step.file, current, step.text);
    }
    case 'remove': {
      const id = key('file', step.file);
      const current = read(step.file);
      if (current === null || owned[id] !== hash(current)) return [];
      if (!check) rmSync(step.file);
      delete owned[id];
      return [step.file];
    }
    case 'yaml-servers': {
      const current = read(step.file);
      const document = YAML.parseDocument(current ?? CONTINUE_SKELETON);
      const changed = [];
      const upsert = (list, value) => {
        const id = key('yaml', step.file, list);
        const node = document.get(list);
        const items = node ? node.toJSON() : [];
        const at = items.findIndex((item) => item && item.name === SERVER);
        if (at !== -1 && JSON.stringify(items[at]) === JSON.stringify(value)) {
          if (owned[id]) owned[id] = hash(value);
          return;
        }
        if (at !== -1 && owned[id] !== hash(items[at])) {
          preserve(step.file, `its edited ${list} entry`);
          return;
        }
        if (!node) document.set(list, document.createNode([value]));
        else if (at === -1) node.add(document.createNode(value));
        else node.set(at, document.createNode(value));
        owned[id] = hash(value);
        changed.push(list);
      };
      upsert('mcpServers', step.value);
      upsert('rules', { name: SERVER, rule: step.rule.trim() });
      return changed.length
        ? write(step.file, current, document.toString())
        : [];
    }
    case 'hooks': {
      const result = installClientHooks({
        root,
        client: step.client,
        destination: step.dest,
        check,
        rewrite: step.rewrite ?? null,
      });
      if (!check) {
        for (const file of result.files) {
          if (!existsSync(file)) continue;
          owned[key('hookfile', file)] = hash(readFileSync(file, 'utf8'));
          // Only our own extensionless wrappers are made executable.
          if (
            step.executable &&
            context.platform !== 'win32' &&
            !/\.[^\\/]+$/.test(file)
          )
            chmodSync(file, 0o755);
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
 * Only what the record says we wrote AND that still hashes to it; everything
 * else is the user's, and a kept item is named in the notes.
 */
function revert(step, context) {
  const { apply: applying, owned } = context;
  const keep = (file, why) => {
    context.notes.push(`${file}: kept, ${why}`);
    return [];
  };
  const write = (file, current, next) => {
    if (current === null || contentMatches(current, next)) return [];
    // A file the install created (no backup was needed) and that now holds
    // nothing goes back to not existing.
    const created = !existsSync(`${file}.before-token-optimizer`);
    let empty = !next.trim();
    try {
      empty ||= Object.keys(parseJsonc(next)).length === 0;
    } catch {
      // Not JSON; only a blank file counts as empty.
    }
    if (applying) {
      if (created && empty) rmSync(file);
      else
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
  const release = (id) => {
    if (applying) delete owned[id];
  };

  switch (step.kind) {
    case 'json': {
      const id = key('json', step.file, JSON.stringify(step.path));
      const current = read(step.file);
      const value = valueAt(current, step.path);
      if (!owned[id] || value === undefined) return [];
      if (hash(value) !== owned[id])
        return keep(step.file, `its ${step.path.join('.')} entry was edited`);
      release(id);
      return write(step.file, current, prune(current, step.path));
    }
    case 'json-list': {
      const id = key('list', step.file, step.item);
      const current = read(step.file);
      const list = valueAt(current, step.path);
      if (!owned[id] || !Array.isArray(list) || !list.includes(step.item))
        return [];
      release(id);
      const rest = list.filter((item) => item !== step.item);
      return write(
        step.file,
        current,
        rest.length
          ? editJsoncArray(current, step.path, (item) => item !== step.item)
          : prune(current, step.path)
      );
    }
    case 'hook-events': {
      const current = read(step.file);
      if (current === null || !owned[key('hooks', step.file)]) return [];
      release(key('hooks', step.file));
      const hooks = parseJsonc(current).hooks ?? {};
      let next = current;
      for (const [event, entries] of Object.entries(hooks)) {
        if (!Array.isArray(entries)) continue;
        const kept = entries.filter((entry) => !step.owns(entry));
        if (kept.length === entries.length) continue;
        next = kept.length
          ? editJsoncArray(next, ['hooks', event], (entry) => !step.owns(entry))
          : prune(next, ['hooks', event]);
      }
      return write(step.file, current, next);
    }
    case 'toml-server': {
      const id = key('toml', step.file);
      const current = read(step.file);
      if (!owned[id] || current === null) return [];
      const server = TOML.parse(current).mcp_servers?.[SERVER];
      if (!server) return [];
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
      release(id);
      const next = `${text.slice(0, at).replace(/\n+$/, '\n')}${text.slice(at + table.length).replace(/^\n+/, '')}`;
      return write(step.file, current, next.trim() ? next : '');
    }
    case 'guidance': {
      const id = key('guidance', step.file);
      const current = read(step.file);
      const body = guidanceBody(current);
      if (!owned[id] || body === null) return [];
      if (hash(body) !== owned[id])
        return keep(step.file, 'the token-optimizer guidance there was edited');
      release(id);
      return write(step.file, current, removeGuidance(current));
    }
    case 'file': {
      const id = key('file', step.file);
      const current = read(step.file);
      if (!owned[id] || current === null) return [];
      if (hash(current) !== owned[id]) return keep(step.file, 'it was edited');
      release(id);
      if (applying) rmSync(step.file);
      return [step.file];
    }
    case 'remove':
      return [];
    case 'yaml-servers': {
      const current = read(step.file);
      if (current === null) return [];
      const document = YAML.parseDocument(current);
      let removed = false;
      for (const list of ['mcpServers', 'rules']) {
        const id = key('yaml', step.file, list);
        const node = document.get(list);
        if (!owned[id] || !node) continue;
        const items = node.toJSON();
        const at = items.findIndex((item) => item && item.name === SERVER);
        if (at === -1) continue;
        if (hash(items[at]) !== owned[id]) {
          keep(step.file, `its token-optimizer ${list} entry was edited`);
          continue;
        }
        node.delete(at);
        if (!node.items.length) document.delete(list);
        release(id);
        removed = true;
      }
      if (!removed) return [];
      // The skeleton written for a file that did not exist is ours too.
      const onlySkeleton =
        JSON.stringify(document.toJSON() ?? {}) ===
          JSON.stringify(YAML.parse(CONTINUE_SKELETON)) &&
        !existsSync(`${step.file}.before-token-optimizer`);
      return write(step.file, current, onlySkeleton ? '' : document.toString());
    }
    case 'hooks': {
      const ours = [];
      for (const [id, digest] of Object.entries(owned)) {
        if (!id.startsWith('hookfile:')) continue;
        const file = id.slice('hookfile:'.length);
        if (!slash(file).startsWith(`${slash(step.dest)}/`)) continue;
        const current = read(file);
        if (current === null) {
          release(id);
          continue;
        }
        if (hash(current) !== digest) {
          keep(file, 'it was edited');
          continue;
        }
        ours.push(file);
        release(id);
      }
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
 * Removes what configureClients wrote, from every client the record names. A
 * dry run unless `apply`, like the rest of the uninstall.
 */
export function unconfigureClients({
  root = ROOT,
  home = homedir(),
  env = process.env,
  platform = process.platform,
  apply: applying = false,
} = {}) {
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
    configured: new Set(),
  };
  for (const client of clientSetups(context)) {
    const entry = record.clients[client.id];
    if (!entry) continue;
    const owned = applying ? entry.owned : { ...entry.owned };
    try {
      const changed = client
        .steps()
        .reverse()
        .flatMap((step) =>
          revert(step, { ...context, apply: applying, owned })
        );
      if (applying) {
        // Inactive from here on, even if something was kept: an edited rule
        // left in place is not a request to configure the client again.
        entry.active = false;
        if (!Object.keys(entry.owned).length) delete record.clients[client.id];
      }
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
  if (applying) saveRecord(home, record);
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
  const record = loadRecord(home);
  const context = {
    root,
    home,
    env,
    platform,
    check,
    notes: [],
    record,
    configured: new Set(),
  };
  const rows = [];
  for (const client of clientSetups(context)) {
    if (only && !only.includes(client.id)) continue;
    if (existing && !record.clients[client.id]?.active) continue;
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
      const entry = record.clients[client.id] ?? { active: false, owned: {} };
      const owned = check ? { ...entry.owned } : entry.owned;
      const changed = client
        .steps()
        .flatMap((step) => apply(step, { ...context, owned }));
      context.configured.add(client.id);
      if (!check) {
        entry.active = true;
        record.clients[client.id] = entry;
        saveRecord(home, record);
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
