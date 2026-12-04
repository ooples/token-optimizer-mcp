#!/usr/bin/env node
/**
 * Installs one client's hook directory, composing the core INTO THE DESTINATION.
 *
 * WHY THIS EXISTS, and why the obvious cheaper design does not work. The ten
 * client integrations vendor byte-identical copies of the same core: 518 files
 * carrying 96 distinct blobs, 10.87MB of tarball for 1.44MB of unique content.
 * Dropping them from `files` and composing each copy on the installed machine
 * was tried (#477) and shipped a package in which all ten were silently inert,
 * because NO CLIENT RUNS ITS HOOKS FROM INSIDE THE INSTALLED PACKAGE. Each runs
 * them from a copy at a path the client dictates -- `.cursor/hooks/...`,
 * `$HOME/.codex/hooks/`, `.github/hooks/`, `${extensionPath}/hooks/` -- and a
 * copy there has no package tree above it, so nothing it runs can find the
 * composer, and the directory it was copied from had no `lib/` either.
 *
 * The inversion that does work: run the composer FROM the package, where it can
 * always be found, and have it write TO the destination, where the files are
 * actually needed. That is this script. It replaces the `cp -r` in every
 * documented install, which is what makes excluding the ten copies safe.
 */

import {
  copyFileSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { homedir } from 'node:os';
import { CLIENT_HOOK_INSTALLS } from '../hooks-core/capabilities.mjs';
import { composeCoreFile, coreFiles } from './lib/hook-core.mjs';
import { contentMatches, readIfExists } from './lib/text.mjs';
import { isMainModule } from './lib/main-module.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');

/**
 * The core's path RELATIVE TO THE DESTINATION, where it is not simply `lib`.
 *
 * The entries import `./lib/adapter.mjs`, so the core has to land beside
 * whichever directory holds them. Cline is the one that differs: its wrappers
 * sit at the top of `hooks/` and its .mjs entries one level down, so a core
 * written at the top would be imported by nothing.
 */
const LIB_WITHIN_DESTINATION = Object.freeze({
  cline: join('token-optimizer', 'lib'),
  'codex-plugin': join('hooks', 'lib'),
});

/**
 * The one client CLIENT_HOOK_INSTALLS has no entry for.
 *
 * EVERYTHING ELSE IS READ FROM THAT REGISTRY, deliberately. It already records
 * each client's source directory, whether the destination is project- or
 * home-relative, and the path the doctor diagnoses against -- and
 * generate-client-configs.mjs throws on any instruction that disagrees with it.
 * A second copy of those paths here would be the same fact in two places, which
 * is the arrangement that comment warns about.
 */
const UNREGISTERED = Object.freeze({
  'codex-plugin': Object.freeze({
    source: join('src', 'integrations', 'codex', 'plugin'),
    base: null,
    dir: null,
  }),
});

/** Every client this command can install. */
export const CLIENT_KEYS = Object.freeze([
  ...Object.keys(CLIENT_HOOK_INSTALLS),
  ...Object.keys(UNREGISTERED),
]);

/**
 * Resolves one client to a source, a destination and a core path.
 *
 * A null `dir` in the registry means that client chooses its own path and we
 * refuse to guess -- gemini and qwen are recorded that way on purpose, because
 * a plausible-looking guess writes a directory the client never reads and then
 * reports success. Those require --dest.
 */
export function specFor(client, { cwd = process.cwd() } = {}) {
  const registered = CLIENT_HOOK_INSTALLS[client] ?? UNREGISTERED[client];
  if (!registered) {
    throw new Error(
      `unknown client ${JSON.stringify(client)}; expected one of ${CLIENT_KEYS.join(', ')}`
    );
  }
  const base =
    registered.base === 'home'
      ? homedir()
      : registered.base === 'project'
        ? cwd
        : null;
  return {
    source: registered.source.split('/').join(sep),
    lib: LIB_WITHIN_DESTINATION[client] ?? 'lib',
    defaultDestination:
      base && registered.dir ? join(base, ...registered.dir.split('/')) : null,
    // Resolved the same way as `source`: relative to the package root, against
    // the same base the registry already declares. A client with no plugin
    // install simply has no entry, and the installer does nothing extra.
    plugin: registered.plugin
      ? {
          source: registered.plugin.source.split('/').join(sep),
          dir: registered.plugin.dir.split('/').join(sep),
        }
      : null,
    guidance: registered.guidance
      ? {
          source: registered.guidance.source.split('/').join(sep),
          dir: registered.guidance.dir.split('/').join(sep),
        }
      : null,
  };
}

/**
 * The client root, recovered from the hooks destination's layout, or null when
 * the destination is not that layout.
 *
 * OpenCode reads its plugin from `<root>/.opencode/plugins/*.js` and its
 * guidance from `<root>/AGENTS.md`, while the hooks it is given live at
 * `<root>/.opencode/hooks/token-optimizer`. Anchoring on the shape (hooks dir,
 * parent named `hooks`, grandparent named `.opencode`) recovers `<root>` and
 * re-applies each registry path to it. Counting levels and pasting the whole
 * `dir` back on would produce `<root>/.opencode/.opencode/plugins`, and then
 * `--check` would grade a file nobody reads; guessing a root for an arbitrary
 * --dest would write files outside the directory the caller named.
 */
function clientRootFor(spec, target) {
  if (!spec.plugin) return null;
  const hooksParent = dirname(target);
  const dotDir = dirname(hooksParent);
  // All three levels: `.opencode/hooks/custom` is not the layout either, and
  // placing extras for it would write outside the directory the caller named.
  if (
    basename(target) !== 'token-optimizer' ||
    basename(hooksParent) !== 'hooks' ||
    basename(dotDir) !== '.opencode'
  ) {
    return null;
  }
  return dirname(dotDir);
}

function pathFrom(clientRoot, dir) {
  return join(clientRoot, ...dir.split(sep));
}

/**
 * Markers around the part of a guidance file this package owns.
 *
 * Same shape as the managed-shell block: the file is the user's, the region is
 * ours, and anything outside it survives an install. Without markers, shipping
 * the guidance would mean choosing between clobbering a project's AGENTS.md and
 * leaving enforcement un-routed -- the failure this file exists to fix.
 */
const GUIDANCE_BEGIN = '<!-- >>> token-optimizer managed guidance >>> -->';
const GUIDANCE_END = '<!-- <<< token-optimizer managed guidance <<< -->';

/**
 * Splice the managed guidance into a file, or refuse when its markers cannot be
 * trusted. Returns `{ contents }` for the text to write, or `{ refused: true }`
 * when a begin marker is missing its end: guessing where the region stops would
 * delete whatever the user wrote after it.
 */
function mergeGuidance(existing, contents) {
  const region = `${GUIDANCE_BEGIN}\n${contents.trimEnd()}\n${GUIDANCE_END}`;
  // null is a file that does not exist; an empty file is ''
  if (existing === null || existing === undefined)
    return { contents: `${region}\n` };
  const start = existing.indexOf(GUIDANCE_BEGIN);
  const stop = existing.indexOf(GUIDANCE_END);
  if (start === -1 && stop === -1) {
    // additive: the whole existing file is kept, the block is appended
    return { contents: `${existing.trimEnd()}\n\n${region}\n` };
  }
  // Exactly one begin and one end, in order; a repeated marker of either
  // kind leaves no single region to replace.
  if (
    start === -1 ||
    stop < start ||
    existing.indexOf(GUIDANCE_BEGIN, start + 1) !== -1 ||
    existing.indexOf(GUIDANCE_END, stop + 1) !== -1
  ) {
    return { refused: true };
  }
  // Only the marker-delimited text is replaced; what surrounds it, including
  // the newline before any instructions after it, is kept as it was, so a
  // reinstall writes the same bytes.
  const rebuilt =
    existing.slice(0, start) +
    region +
    existing.slice(stop + GUIDANCE_END.length);
  return { contents: `${rebuilt.trimEnd()}\n` };
}

/**
 * The guidance file's text: null when it does not exist, undefined when it
 * exists and cannot be read. The two differ: merging into a file that could
 * not be read would replace the project's instructions with ours alone.
 */
function readGuidance(path) {
  try {
    return readFileSync(path, 'utf8');
  } catch (error) {
    return error && error.code === 'ENOENT' ? null : undefined;
  }
}

/** Every file under `from`, as destination-relative paths, skipping any lib dir. */
function entryFiles(from, prefix = '') {
  const out = [];
  for (const item of readdirSync(from, { withFileTypes: true })) {
    if (item.isDirectory()) {
      if (item.name === 'lib') continue;
      out.push(...entryFiles(join(from, item.name), join(prefix, item.name)));
      continue;
    }
    out.push(join(prefix, item.name));
  }
  return out;
}

/**
 * Writes `contents` to `path` so no reader ever sees a partial file.
 *
 * A client can fire several hooks at once -- parallel pre-tool calls are normal
 * -- and a plain writeFileSync onto the live path lets one process import an
 * `adapter.mjs` the other is halfway through writing. That import throws inside
 * a catch block that is deliberately silent, so the hook fails open and says
 * nothing. Writing a temporary file in the SAME directory and renaming it is
 * atomic on both platforms; a different directory would not be.
 */
function writeAtomic(path, contents) {
  const temporary = `${path}.tmp-${process.pid}`;
  try {
    writeFileSync(temporary, contents);
    renameSync(temporary, path);
  } catch (error) {
    try {
      rmSync(temporary, { force: true });
    } catch {
      // The rename already failed; the caller is told about that, not this.
    }
    throw error;
  }
}

/**
 * Installs one client, returning what it wrote.
 *
 * ADAPTER.MJS IS WRITTEN LAST, deliberately. Every generated entry tests for it
 * before importing, so "adapter.mjs exists" has to mean "the whole core landed"
 * rather than "a write was in progress". Ordering it last is what makes that
 * check honest at no cost.
 *
 * `destination` WRITES ELSEWHERE AND CONFIGURES NOTHING. This command composes
 * a directory; the client's own config -- `hooks.json`, `settings.json`, an
 * extension manifest -- is what points the client at one, and nothing here
 * edits it. A destination the client does not already read leaves the hooks
 * installed and unused, which looks exactly like a successful install. So it
 * has to be the path that config names: the registry default for the clients
 * that have one, and for `gemini`, `qwen` and `codex-plugin` -- which resolve
 * their hook directory at runtime -- the path the user resolves it to, which
 * is why it is required there.
 */
export function installClientHooks({
  root = ROOT,
  client,
  destination,
  cwd = process.cwd(),
  check = false,
  // A user-level install runs the same entries from a fixed home directory, so
  // a wrapper that names its script by project path is rewritten to the
  // absolute one. Returns the new text, the text unchanged, or null to leave a
  // file out (a repository manifest that means nothing in that directory).
  rewrite = null,
  // Asked before an existing file that differs is replaced; false leaves it
  // as it is (reported in `kept`). The user-level configurator answers from
  // its ownership record, so a script the user edited is never overwritten.
  mayReplace = null,
  // Told of each file just BEFORE it is written, so a caller can record the
  // intent first; a write whose intent cannot be recorded is not made.
  onWriting = null,
  // Told of each file as soon as it is written.
  onWritten = null,
} = {}) {
  const spec = specFor(client, { cwd });
  if (!destination && !spec.defaultDestination) {
    throw new Error(
      `${client} chooses its own hook directory, so --dest is required`
    );
  }
  const target = destination ?? spec.defaultDestination;

  const from = join(root, spec.source);
  const libraryDirectory = join(target, spec.lib);
  const names = coreFiles(root);
  const last = 'adapter.mjs';
  const ordered = [...names.filter((n) => n !== last), last];
  const written = [];
  const pending = [];
  // Every path this install owns, current or not: what an uninstall may remove.
  const files = [];
  const kept = [];
  /** Queues `contents` for `destinationPath` unless it is current or kept. */
  const plan = (item) => {
    files.push(item.destinationPath);
    const current = readIfExists(item.destinationPath);
    if (contentMatches(current, item.contents)) return;
    if (
      current !== null &&
      mayReplace &&
      !mayReplace(item.destinationPath, current)
    ) {
      kept.push(item.destinationPath);
      return;
    }
    // The bytes this decision was made on; the write is refused if they change.
    pending.push({ ...item, expected: current });
  };

  for (const name of entryFiles(from)) {
    const source = join(from, name);
    const destinationPath = join(target, name);
    if (rewrite) {
      const contents = rewrite(name, readIfExists(source) ?? '');
      if (contents === null) continue;
      plan({ kind: 'core', contents, destinationPath, name });
      continue;
    }
    plan({
      kind: 'entry',
      source,
      contents: readIfExists(source) ?? '',
      destinationPath,
      name,
    });
  }
  for (const name of ordered) {
    plan({
      kind: 'core',
      contents: composeCoreFile(root, name),
      destinationPath: join(libraryDirectory, name),
      name,
    });
  }

  // OpenCode only runs these hooks through its plugin, so a hooks directory on its
  // own is a folder of dead files that reports success. The plugin, and the guidance
  // file its `instructions` entry loads, are part of the install -- not README steps
  // a user has to remember.
  const clientRoot = clientRootFor(spec, target);
  const extrasSkipped = Boolean(spec.plugin) && clientRoot === null;
  const extraDestinations = {};
  const extraRefusals = [];
  if (clientRoot) {
    for (const kind of ['plugin', 'guidance']) {
      const entry = spec[kind];
      if (!entry) continue;
      const contents = readIfExists(join(root, entry.source));
      // readIfExists() yields null for a missing file: a registry entry that
      // points at nothing must fail loudly, not install an empty plugin.
      if (!contents) {
        throw new Error(
          `${kind} source missing from the package: ${entry.source}`
        );
      }
      const destinationPath = pathFrom(clientRoot, entry.dir);
      extraDestinations[kind] = destinationPath;
      if (kind === 'guidance') {
        const existing = readGuidance(destinationPath);
        if (existing === undefined) {
          extraRefusals.push(destinationPath);
          continue;
        }
        const merged = mergeGuidance(existing, contents);
        if (merged.refused) {
          extraRefusals.push(destinationPath);
          continue;
        }
        if (contentMatches(existing, merged.contents)) continue;
        pending.push({
          kind,
          contents: merged.contents,
          destinationPath,
          name: basename(destinationPath),
        });
        continue;
      }
      if (contentMatches(readIfExists(destinationPath), contents)) continue;
      pending.push({
        kind,
        contents,
        destinationPath,
        name: basename(destinationPath),
      });
    }
  }

  const pendingExtras = new Set(
    pending
      .filter((item) => item.kind === 'plugin' || item.kind === 'guidance')
      .map((item) => item.kind)
  );
  const pluginTarget = extraDestinations.plugin ?? null;
  const guidanceTarget = extraDestinations.guidance ?? null;
  const pluginPending = pendingExtras.has('plugin');
  const guidancePending = pendingExtras.has('guidance');
  // A refused guidance file is missing guidance too: still something to fix.
  const extrasPending =
    pluginPending || guidancePending || extraRefusals.length > 0;

  const report = {
    client,
    destination: target,
    written,
    pending,
    plugin: pluginTarget,
    pluginPending,
    guidance: guidanceTarget,
    guidancePending,
    guidanceRefused: extraRefusals,
    extrasPending,
    extrasSkipped,
    files,
    kept,
  };

  if (check) return report;

  for (const item of pending) {
    // Saved over since it was planned (an editor, another install): the
    // approval was for other bytes, so the file is left as it now is.
    if (item.expected !== undefined) {
      // Exact bytes, and missing stays distinct from any content: a file
      // created meanwhile, or a line-ending-only edit, is still a change.
      if (readIfExists(item.destinationPath) !== item.expected) {
        kept.push(item.destinationPath);
        continue;
      }
    }
    onWriting?.(item.destinationPath, item.contents);
    mkdirSync(dirname(item.destinationPath), { recursive: true });
    if (item.kind === 'entry') {
      copyFileSync(item.source, item.destinationPath);
    } else {
      writeAtomic(item.destinationPath, item.contents);
    }
    // The plugin and guidance live at the project root, outside the hooks
    // directory; a "..\..\plugins\..." relative path reads like a bug, so the
    // real location is reported instead.
    const shown = relative(target, item.destinationPath);
    written.push(shown.startsWith('..') ? item.destinationPath : shown);
    onWritten?.(item.destinationPath, item.contents);
  }
  return report;
}

if (isMainModule(import.meta.url)) {
  const argv = process.argv.slice(2);
  const valueOf = (flag) => {
    const at = argv.indexOf(flag);
    return at === -1 ? undefined : argv[at + 1];
  };
  const client = valueOf('--client');
  if (!client || argv.includes('--help')) {
    console.log(
      [
        `usage: token-optimizer-install-client --client <${CLIENT_KEYS.join('|')}> [--dest <dir>] [--check]`,
        '',
        '--dest writes to another directory. It changes no client config, so it',
        "has to be the directory that client's own config already reads.",
      ].join('\n')
    );
    process.exit(client ? 0 : 1);
  }
  try {
    const result = installClientHooks({
      client,
      destination: valueOf('--dest'),
      check: argv.includes('--check'),
    });
    if (argv.includes('--check')) {
      const files = result.pending.length;
      const state =
        files === 0
          ? `${client} hooks already current in ${result.destination}`
          : `${client} would write ${files} file(s) to ${result.destination}`;
      console.log(state);
      if (result.pluginPending) {
        console.log(
          `  plugin MISSING, so these hooks would never run: ${result.plugin}`
        );
      } else if (result.plugin) {
        console.log(`  plugin present: ${result.plugin}`);
      }
      if (result.guidanceRefused.length) {
        for (const path of result.guidanceRefused) {
          console.log(`  guidance NOT changed, merge it by hand: ${path}`);
        }
      } else if (result.guidancePending) {
        console.log(
          `  guidance MISSING, so the tool routing policy is not loaded: ${result.guidance}`
        );
      } else if (result.guidance) {
        console.log(`  guidance present: ${result.guidance}`);
      }
      if (result.extrasSkipped) {
        console.log(
          `  plugin and guidance skipped: --dest is not a ${client} layout,`
        );
        console.log(
          '    so the project root cannot be derived. Install without --dest to place them.'
        );
      }
      // A missing plugin is a broken install even when every hook file is current.
      process.exit(files === 0 && !result.extrasPending ? 0 : 1);
    }
    console.log(
      result.written.length === 0
        ? `${client} hooks already current in ${result.destination}`
        : `installed ${client} hooks: ${result.written.length} file(s) in ${result.destination}`
    );
    if (result.plugin) console.log(`  plugin: ${result.plugin}`);
    for (const path of result.guidanceRefused) {
      console.log(`  guidance NOT changed, merge it by hand: ${path}`);
    }
    if (result.guidance && !result.guidanceRefused.length) {
      console.log(`  guidance: ${result.guidance}`);
    }
    if (result.extrasSkipped) {
      console.log(
        `  plugin and guidance skipped: --dest is not a ${client} layout, so install without --dest to place them`
      );
    }
  } catch (error) {
    console.error(
      `could not install ${client} hooks: ${error && error.message ? error.message : String(error)}`
    );
    process.exit(1);
  }
}
