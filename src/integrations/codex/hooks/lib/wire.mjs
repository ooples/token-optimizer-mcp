// GENERATED FILE -- do not edit.
// Source of truth: src/hooks-core/wire.mjs. Regenerate with `npm run sync:hooks`.
/**
 * Wiring our hooks into a settings file without destroying anybody else's.
 *
 * The installer this replaces did one of two things depending on whether `jq`
 * happened to be present: with it, a shallow merge that REPLACED the whole
 * `hooks` object; without it, a straight overwrite of the entire settings file.
 * Both destroyed every hook the user had configured, which is the exact
 * behaviour the uninstaller promises we never engage in -- and it was silent.
 *
 * So the merge lives here, in one tested implementation both installers call,
 * with three rules:
 *
 *   ADDITIVE     Entries we do not recognise are left exactly as they are, in
 *                their original order. We append; we never rewrite.
 *   IDEMPOTENT   Running the installer twice produces one set of entries, not
 *                two. Ours are identified by a marker in the command string
 *                rather than by position, so an entry that has moved is still
 *                ours and one that appeared at our old index is not.
 *   REVERSIBLE   The same identification drives unwiring, so removal takes out
 *                exactly what installation put in.
 */

/** Anything containing this in its command is ours. */
export const MARKER = 'token-optimizer';

/**
 * The flag we append to every hook command we install, purely to say it is ours.
 *
 * OWNERSHIP BY PATH SHAPE COULD ALWAYS BE IMITATED. Narrowing it twice -- to the
 * command's entrypoint, then to a `token-optimizer` path SEGMENT plus one of our
 * own filenames -- removed every realistic collision but not the deliberate one:
 * a user hook at `/workspace/token-optimizer/stop.mjs` reproduces the whole
 * shape. An argument we write and nobody else has no such failure mode.
 *
 * Safe to add: every hook file in this product reads its payload from stdin and
 * none of them looks at argv, so the flag is inert.
 */
export const OWNERSHIP_FLAG = '--token-optimizer-hook';

/** The events we wire, and which hook file serves each. */
/**
 * Every event this product needs, for the SCRIPT install path.
 *
 * THIS LIST WAS MISSING HALF THE PRODUCT. It carried SessionStart, PreToolUse
 * and PreCompact only, while src/plugin/hooks/hooks.json -- the manifest a plugin
 * install reads -- also registers PostToolUse and Stop. Nothing compared the
 * two, so the drift was invisible to every gate: `sync:hooks:check` verifies
 * that the vendored hook SOURCES match hooks-core and says nothing about which
 * events an install actually registers.
 *
 * What a script install therefore lost:
 *
 *   PostToolUse   no tool-outcome capture, no authored-content store, no eager
 *                 staleness marking -- the measurement half records nothing
 *   Stop          no harvest at all -- the LEARNING half never runs, so the
 *                 knowledge graph stays empty however long the session ran
 *
 * A hook that is never invoked is indistinguishable from a hook that decides to
 * do nothing, which is exactly why this survived: the code was present, tested
 * and correct, and simply never called on that path.
 *
 * tests/hooks/install-paths-agree.test.mjs now compares this list against the
 * manifest, event by event and matcher by matcher.
 */
export const WIRING = [
  { event: 'SessionStart', file: 'session-start.mjs', matcher: null },
  // The task category and the output-discipline block arrive with the prompt:
  // SessionStart defers the block to it (task-session.mjs), so a script install
  // without this entry never said the block and never classified a task.
  { event: 'UserPromptSubmit', file: 'user-prompt-submit.mjs', matcher: null },
  { event: 'PreToolUse', file: 'pretooluse-router.mjs', matcher: 'Read|Grep|Glob|Edit|MultiEdit|Write|Bash|PowerShell|WebFetch|WebSearch' },
  // Records which agent made each cached-file call, so the server scopes its cache per agent (#488).
  { event: 'PreToolUse', file: 'agent-scope.mjs', matcher: 'mcp__.*__(?:smart_read|smart_config_read|smart_write|smart_edit)' },
  // Before an agent is spawned: its report budget, and what a fork or a batch
  // costs (agent-spawn.mjs, #567). Fires once per agent, not per tool call.
  { event: 'PreToolUse', file: 'agent-spawn.mjs', matcher: 'Agent|Task' },
  // NOT Read, Agent or Task: each matched call spawns this hook (~170 ms: Node
  // start plus module load). For a Read its only work, the unchanged re-read
  // pointer, never fires -- Claude Code answers an unchanged re-read itself --
  // and for Agent/Task it is lean handoffs, which never fired across the
  // benchmarks and are opt-in (output-compact.mjs, leanHandoffEnabled).
  { event: 'PostToolUse', file: 'post-tool.mjs', matcher: 'Edit|MultiEdit|Write|Bash|PowerShell|Grep|mcp__.*__(?:smart_edit|smart_write)' },
  // The loop guard (loopguard.mjs): a failed call fires only this event, never
  // PostToolUse, so a failing loop is invisible without it. Unmatched, because
  // it fires only on failure and a loop can fail in any tool.
  { event: 'PostToolUseFailure', file: 'post-tool-failure.mjs', matcher: null },
  { event: 'PreCompact', file: 'precompact-optimize.mjs', matcher: null },
  { event: 'Stop', file: 'stop.mjs', matcher: null },
  // What each finished agent cost, and the subagent cache-TTL tier its evidence
  // justifies (agent-ledger.mjs). One bounded transcript read per agent.
  { event: 'SubagentStop', file: 'subagent-stop.mjs', matcher: null },
];

/**
 * The hook filenames we have ever installed.
 *
 * WIRING ALONE IS ONLY TODAY'S LIST. `stop-harvest.mjs` served Stop and
 * `large-read-advisor.mjs` served PreToolUse in earlier plugin manifests, and
 * entries naming them are still in users' settings files: one machine carried a
 * 5.5.0 `stop-harvest.mjs` entry beside a 7.4.3 plugin, unremovable because
 * nothing recognised the name.
 */
const RETIRED_FILES = ['stop-harvest.mjs', 'large-read-advisor.mjs'];
const OUR_FILES = new Set([...WIRING.map((w) => w.file), ...RETIRED_FILES]);

/**
 * The npm package's own hook directories, which a global install wired directly.
 *
 * `npm install -g @ooples/token-optimizer-mcp` put entries into settings.json that
 * run the hooks IN PLACE, from `<npm root>/@ooples/token-optimizer-mcp/plugin/hooks`
 * (or `/hooks` in older layouts). Those paths carry no `hooks/token-optimizer`
 * segment, so the path rule below never claimed them: a later plugin install then
 * ran beside them, and a 5.5.0 router -- which predates `assist` and refuses under
 * it -- kept denying calls the plugin allowed.
 */
const NPM_PACKAGE_HOOKS = /(^|\/)node_modules\/@ooples\/token-optimizer-mcp\/(plugin\/)?hooks$/;

/**
 * The PowerShell and shell dispatchers the first installers wired.
 *
 * install-hooks.* used to download `dispatcher.ps1` / `dispatcher.sh` into
 * `~/.claude-global/hooks` and wire every phase at it, matcher `*`. The current
 * installers no longer do, but nothing removed the old entries, so an upgraded
 * machine kept spawning PowerShell on every tool call beside the new router.
 */
const LEGACY_DISPATCHER = /(^|\/)\.claude-global\/hooks\/dispatcher\.(ps1|sh)$/i;

/** The script a PowerShell `-File` invocation or a shell invocation runs. */
export function dispatcherOf(command) {
  // ONLY THE SCRIPT ACTUALLY INVOKED, never one passed along as an argument --
  // the same rule entrypointOf applies to node. Accepting any token ending in
  // dispatcher.ps1|sh claimed `node ~/audit.mjs ~/.claude-global/hooks/dispatcher.sh`
  // as ours, and unwire/retireStrays would then have deleted a user's hook.
  const tokens = tokenize(command);
  const head = (tokens[0] || '').split('\\').join('/').replace(/^.*\//, '');
  if (/^(?:powershell|pwsh)(\.exe)?$/i.test(head)) {
    const fileAt = tokens.findIndex((token) => /^-file$/i.test(token));
    return fileAt !== -1 && tokens[fileAt + 1] ? tokens[fileAt + 1] : '';
  }
  if (/^(?:bash|sh)(\.exe)?$/i.test(head)) {
    const script = tokens.slice(1).find((token) => !token.startsWith('-'));
    return script || '';
  }
  // The script run directly.
  return /dispatcher\.(ps1|sh)$/i.test(tokens[0] || '') ? tokens[0] : '';
}

/**
 * Is this entry one WE installed?
 *
 * IT USED TO BE `JSON.stringify(entry).includes(MARKER)`, which reads the whole
 * entry -- matcher included -- and deletes anything that merely mentions us. A
 * user with a hook matching `mcp__.*token-optimizer.*` to log optimizer calls,
 * or a script of their own called `token-optimizer-report.mjs`, had it removed
 * by our installer. Silently destroying a user's hooks is the exact behaviour
 * the top of this file says we never engage in, so the identification has to be
 * narrower than "mentions us somewhere".
 *
 * Two conditions, both on the COMMAND alone:
 *
 *   the marker      so a plain `node ~/my/stop.mjs` is not mistaken for ours
 *                   just because we happen to ship a `stop.mjs`
 *   one of OUR      so `token-optimizer-report.mjs` -- which carries the marker
 *   filenames       but is not a file we install -- stays the user's
 *
 * EVERY hook in the entry must qualify. An entry holding one of ours beside one
 * of theirs is left alone: re-installing then appends a duplicate of ours,
 * which is untidy, while the alternative deletes work that was never ours.
 *
 * The filename list has held these five for the life of the file, so nothing
 * installed by an earlier version becomes unremovable.
 */
/**
 * The script `node` actually runs, ignoring flags and later arguments.
 *
 * Scanning the whole command for a `.mjs` name reads ARGUMENTS too, so a user's
 * `node "/hooks/token-optimizer-report.mjs" --template "/hooks/stop.mjs"` looked
 * like ours on the strength of a filename it merely passes along.
 */
/** A command split into shell-ish words, with one level of quoting removed. */
function tokenize(command) {
  return (command.match(/"[^"]*"|'[^']*'|\S+/g) || []).map((token) =>
    token.replace(/^["']|["']$/g, '')
  );
}

/**
 * Does this command carry our ownership flag as a WHOLE argument?
 *
 * Shared rather than private so a second caller cannot reintroduce the
 * substring bug the comment below describes. doctor.mjs asked
 * `command.includes(OWNERSHIP_FLAG)`, which accepts a user's
 * `--token-optimizer-hook-debug` as ours and then reports their missing
 * script as a token-optimizer failure.
 */
export function hasOwnershipFlag(command) {
  return typeof command === 'string' && tokenize(command).includes(OWNERSHIP_FLAG);
}

export function entrypointOf(command) {
  const tokens = tokenize(command);

  const nodeAt = tokens.findIndex((token) =>
    /(^|[/\\])node(\.exe)?$/i.test(token)
  );
  if (nodeAt === -1) return '';

  for (const token of tokens.slice(nodeAt + 1)) {
    if (token.startsWith('-')) continue;
    return token;
  }
  return '';
}

export const isOurs = (entry) => {
  const hooks = Array.isArray(entry?.hooks) ? entry.hooks : [];
  if (!hooks.length) return false;

  return hooks.every((hook) => {
    const command = typeof hook?.command === 'string' ? hook.command : '';

    // The flag settles it outright, and nothing a user writes carries it.
    //
    // A WHOLE ARGUMENT, NOT A SUBSTRING. `includes` also matched a user's
    // `node "/user/stop.mjs" --token-optimizer-hook-debug`, whose flag merely
    // starts with ours -- and having just replaced a path heuristic precisely
    // because it could be imitated, recognising a longer flag as ours would
    // reintroduce the same class of mistake through the mechanism meant to end
    // it.
    if (hasOwnershipFlag(command)) return true;

    const dispatcher = dispatcherOf(command).split('\\').join('/');
    if (dispatcher && LEGACY_DISPATCHER.test(dispatcher)) return true;

    const script = entrypointOf(command).split('\\').join('/');
    if (!script) return false;

    const slash = script.lastIndexOf('/');
    const directory = slash === -1 ? '' : script.slice(0, slash);
    const file = script.slice(slash + 1);

    // A PATH SEGMENT, NOT A SUBSTRING. Both installers put our files in a
    // directory named exactly `token-optimizer` -- `$HOME/.claude-global/hooks/
    // token-optimizer` in the shell installer, the same join in the PowerShell
    // one -- so requiring the segment costs us nothing and stops us claiming a
    // user's `~/token-optimizer-backup/stop.mjs`, which carries the marker only
    // because it borrowed the name.
    // THE LEGACY RULE, for entries written before the flag existed. Dropping it
    // would leave every hook installed by an earlier version unremovable, so it
    // stays -- but narrowed to the directory the installers actually build:
    // both put our files in `<...>/hooks/token-optimizer`, the shell one from
    // `$HOME/.claude-global/hooks` and the PowerShell one from
    // `$env:USERPROFILE\.claude-global\hooks`. Requiring the `hooks` segment as
    // well is what excludes `/workspace/token-optimizer/stop.mjs`, which
    // reproduces everything else about our layout.
    const inOurDirectory =
      new RegExp(`(^|/)hooks/${MARKER}$`).test(directory) ||
      NPM_PACKAGE_HOOKS.test(directory);

    return inOurDirectory && OUR_FILES.has(file);
  });
};

/**
 * Returns a NEW settings object with our hooks wired in.
 *
 * `hooksDir` is where the hook files were installed. The command embeds it
 * directly, which is what puts the marker into the settings file and therefore
 * what makes this removable later.
 */
export function wire(settings, hooksDir, { exists } = {}) {
  const next = { ...(settings || {}) };
  const hooks = { ...(next.hooks || {}) };
  // AN EVENT CAN CARRY MORE THAN ONE OF OUR HOOKS (PreToolUse holds the router
  // and the agent-scope recorder). Our previous entries are cleared once per
  // event, before its first hook is added -- clearing per hook made the second
  // remove the first, and an install silently lost its pre-tool router.
  const cleared = new Set();

  for (const { event, file, matcher } of WIRING) {
    // A command written into settings.json outlives this process, so the file it
    // names has to be there. Wiring a directory that does not hold the hooks
    // produces a settings file that looks correct and fails on every turn with
    // MODULE_NOT_FOUND, long after the installer that caused it has exited --
    // which is exactly how an upgrade that wired its own staging directory went
    // unnoticed until the OS cleaned that directory up.
    //
    // Deliberately NOT a rule about WHERE the directory is. Any folder is
    // legitimate -- /tmp, a CI workspace, anywhere the user chose to install --
    // so this asks only whether the hook is present. `exists` is injected rather
    // than imported to keep this module free of node:fs, because it is vendored
    // into every client integration and tested as pure logic.
    if (typeof exists === 'function' && !exists(`${hooksDir}/${file}`)) {
      throw new Error(
        `[token-optimizer-mcp] refusing to wire ${event}: no ${file} in ${hooksDir}. ` +
          'Point the installer at the directory that holds the installed hooks.',
      );
    }

    const existing = Array.isArray(hooks[event]) ? hooks[event] : [];
    // Drop only OUR previous entries, so re-running the installer does not
    // stack duplicates and does not touch anyone else's -- and only the first
    // time this event is seen, so our own entries added this run survive.
    const theirs = cleared.has(event)
      ? existing
      : existing.filter((entry) => !isOurs(entry));
    cleared.add(event);

    const ours = {
      ...(matcher ? { matcher } : {}),
      hooks: [
        {
          type: 'command',
          command:
            `node "${`${hooksDir}/${file}`.split('\\').join('/')}" ` +
            OWNERSHIP_FLAG,
        },
      ],
    };

    hooks[event] = [...theirs, ours];
  }

  next.hooks = hooks;
  return next;
}

/**
 * Returns a NEW settings object with our hooks removed and nothing else
 * touched.
 *
 * An event left with no entries has its key removed rather than left as an
 * empty array, so an uninstall leaves the file as it found it rather than
 * leaving litter that says we were here.
 */
export function unwire(settings) {
  const next = { ...(settings || {}) };
  if (!next.hooks) return next;

  const hooks = {};
  for (const [event, entries] of Object.entries(next.hooks)) {
    if (!Array.isArray(entries)) {
      hooks[event] = entries;
      continue;
    }
    const theirs = entries.filter((entry) => !isOurs(entry));
    if (theirs.length) hooks[event] = theirs;
  }

  if (Object.keys(hooks).length) next.hooks = hooks;
  else delete next.hooks;

  return next;
}

/** Which of our entries are present, for verification and for the manifest. */
export function wiredEntries(settings) {
  const found = [];
  for (const [event, entries] of Object.entries(settings?.hooks || {})) {
    if (!Array.isArray(entries)) continue;
    entries.forEach((entry, index) => {
      if (isOurs(entry)) found.push({ event, index });
    });
  }
  return found;
}

/** A summary of what a wiring would change, for a dry run. */
export function wirePlan(settings, hooksDir) {
  const before = wiredEntries(settings);
  const after = wiredEntries(wire(settings, hooksDir));
  const foreign = Object.entries(settings?.hooks || {}).reduce((sum, [, entries]) => (
    sum + (Array.isArray(entries) ? entries.filter((e) => !isOurs(e)).length : 0)
  ), 0);

  return {
    adding: after.length - before.length,
    replacing: before.length,
    preserving: foreign,
    events: WIRING.map((w) => w.event),
  };
}
