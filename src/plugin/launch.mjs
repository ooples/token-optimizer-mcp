#!/usr/bin/env node
/**
 * Warm-launch shim for the token-optimizer MCP server.
 *
 * WHY THIS EXISTS. The plugin previously launched the server with
 * `npx -y @ooples/token-optimizer-mcp@latest`. That keeps the deliberate
 * "always @latest, no committed version" property (see src/scripts/pin-mcp-version.mjs
 * for why pinning was rejected), but it pays a per-launch cost that npx cannot
 * avoid: it re-resolves the `latest` dist-tag against the registry on EVERY start
 * (~2s) and, on a cold npm cache, downloads and verifies the tarball. Measured on
 * a healthy network:
 *
 *     cold  npx -y ...@latest  -> ~18s to first response   (blows the 30s MCP
 *                                                            connect budget on any
 *                                                            slower network -> the
 *                                                            CONNECT_TIMEOUT users hit)
 *     warm  npx -y ...@latest  -> ~6s   (npx env setup + registry round-trip floor)
 *     node  dist/server/index.js -> ~1.9s  (the server itself; no npx, no network)
 *
 * The server is not slow; the launch mechanism is. This shim keeps the always-latest
 * philosophy while removing the per-launch penalty:
 *
 *   - FAST PATH: if a usable server is already installed in the managed runtime,
 *     spawn it directly with `node` (offline, ~1.9s), then kick off a THROTTLED,
 *     DETACHED background refresh that installs a newer `latest` for the NEXT launch.
 *     So the running session never waits on the network, and the runtime converges
 *     to latest one launch behind — the standard "use cached, update in background"
 *     pattern (npm, VS Code, browsers all do this).
 *   - FIRST RUN / CORRUPT RUNTIME: no managed copy yet. If a copy is already in
 *     the npx cache (every user of the old npx-based config has one), serve THAT
 *     instantly and populate the managed runtime in the background — so even the
 *     first launch is fast. Only a truly cold machine (nothing cached anywhere)
 *     pays a one-time synchronous install before the first spawn.
 *
 * NO VERSION IS COMMITTED ANYWHERE. The shim always asks the registry for `latest`;
 * git carries no version, so nothing here can go stale (the exact property
 * pin-mcp-version.mjs preserves).
 *
 * CORRECTNESS NOTES (the traps this design avoids):
 *   - Version dirs are IMMUTABLE once built. A background refresh installs into a
 *     brand-new versions/<v> dir and only then flips the `current` pointer, so it
 *     never mutates files a running server may still be lazy-`require`-ing.
 *   - The `current` pointer is swapped atomically (write temp + rename).
 *   - A single-flight lock stops concurrent launches (multiple Claude sessions)
 *     from installing on top of each other.
 *   - Signals and exit code are forwarded to the child so Claude Code's MCP
 *     lifecycle (SIGTERM on shutdown, stdin-end) behaves exactly as before.
 */

import { spawn, spawnSync } from 'node:child_process';
import {
  mkdirSync,
  readFileSync,
  writeFileSync,
  existsSync,
  renameSync,
  rmSync,
  readdirSync,
  statSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

// Decoded absolute path to THIS file. Must use fileURLToPath, not
// `new URL(import.meta.url).pathname`, which leaves percent-encoding intact
// (e.g. a space becomes %20) and mishandles the Windows leading-slash — either
// would hand `node` a path that does not exist and silently break the refresh.
const THIS_FILE = fileURLToPath(import.meta.url);

const PACKAGE = '@ooples/token-optimizer-mcp';
const IS_WIN = process.platform === 'win32';
const NPM = IS_WIN ? 'npm.cmd' : 'npm';

// Where the managed runtime lives. Overridable for tests / non-standard homes.
const RUNTIME =
  process.env.TOKEN_OPTIMIZER_RUNTIME ||
  join(homedir(), '.token-optimizer', 'runtime');
const VERSIONS_DIR = join(RUNTIME, 'versions');
const CURRENT_FILE = join(RUNTIME, 'current');
const LOCK_DIR = join(RUNTIME, '.refresh.lock');
const ACTIVE_DIR = join(RUNTIME, 'active');
const LAST_REFRESH_FILE = join(RUNTIME, '.last-refresh');
// A failed refresh is recorded here, NOT in LAST_REFRESH_FILE (#394). Stamping the throttle before
// installing meant one offline launch, or a release npm had not finished propagating, silenced every
// retry for the whole refresh interval.
const REFRESH_FAILED_FILE = join(RUNTIME, '.refresh-failed');
// The plugin's own version could not be installed (not on npm yet, offline). Launches back off
// instead of each waiting out PLUGIN_UPGRADE_WAIT_MS for an install that cannot succeed (#393).
const FLOOR_FAILED_FILE = join(RUNTIME, '.plugin-version-failed');

// Don't hammer the registry on frequent restarts: only background-refresh if it
// has been at least this long since the last attempt. Default 6h; 0 disables the
// throttle (every launch refreshes); a very large value effectively pins to the
// installed copy until it is cleared.
const REFRESH_INTERVAL_MS = numericEnv(
  'TOKEN_OPTIMIZER_REFRESH_INTERVAL_MS',
  6 * 60 * 60 * 1000
);

// After a FAILED refresh, the next attempt is due this soon rather than a whole interval later.
const REFRESH_RETRY_MS = numericEnv('TOKEN_OPTIMIZER_REFRESH_RETRY_MS', 15 * 60 * 1000);

// How often a RUNNING launcher asks whether a refresh is due. The throttle above still decides; this
// only gives it a chance to. Without it a refresh ran at launch alone, and sessions here run for
// days: measured 2026-10-30, 7.6.0 reached the runtime 39.5 h after it was published and 7.7.1
// 12 h after, both at the next launch. 0 disables it.
const REFRESH_RECHECK_MS = numericEnv('TOKEN_OPTIMIZER_REFRESH_RECHECK_MS', 30 * 60 * 1000);

// How long a launch waits for the plugin's own version to install when it has NOTHING ELSE to serve.
// Claude Code gives an MCP server 30 s to answer `initialize`, measured from the spawn of this shim.
//
// A launch that already has a runtime never waits. Blocking here holds the handshake hostage to an
// npm install: measured 2026-12-10 on Windows, a 7.11.0 runtime with the 7.12.0 plugin answered
// `initialize` after ~20 s (15 s of this wait, then a server cold start slowed by the npm install
// running beside it), and in a real session on 2026-12-04 the same upgrade hit CONNECT_TIMEOUT at
// 30 s. Serving the installed runtime answers in about a second; the detached install flips
// `current` when it lands, so hooks pick the new version up at once and the server on the next launch.
const PLUGIN_UPGRADE_WAIT_MS = numericEnv('TOKEN_OPTIMIZER_PLUGIN_UPGRADE_WAIT_MS', 15 * 1000);
const PLUGIN_UPGRADE_RETRY_MS = numericEnv('TOKEN_OPTIMIZER_PLUGIN_RETRY_MS', 10 * 60 * 1000);

/**
 * An exact version to serve, or '' for the normal @latest-tracking behaviour.
 *
 * Without this there is no way to say which build runs. `current` and the npx
 * cache decide, and the npx cache is not a property of the install at all: on a
 * cold runtime the shim serves whatever copy that cache happens to hold, so a
 * machine with 6.0.2 installed was observed serving 6.0.0 on first launch.
 * REFRESH_INTERVAL_MS could not prevent it -- that only throttles the
 * background refresh, it does not choose what is served now.
 *
 * When set, this is authoritative: the npx cache is only accepted if it is the
 * pinned version, no background refresh runs (a refresh exists to move off the
 * current version, which is precisely what a pin forbids), and a missing
 * pinned build is installed at that exact version rather than at latest.
 */
const PINNED_VERSION = String(
  process.env.TOKEN_OPTIMIZER_VERSION || ''
).trim();

/**
 * An exact release, as opposed to anything npm would resolve for us.
 *
 * Ranges (`^9.0.0`), dist-tags (`latest`, `next`) and aliases are all valid
 * `npm install` specs and all resolve to a version chosen by the registry --
 * which defeats a pin, because the value recorded would be the spec rather than
 * what actually installed. Prereleases and build metadata are allowed; a
 * leading `v` is not, so the value matches the directory name it becomes.
 *
 * THE OFFICIAL SEMVER GRAMMAR, not an approximation of it. A looser pattern
 * accepted `01.2.3`, `1.02.3`, `1.2.3-01` and `1.2.3-alpha.` -- none of which
 * are versions npm will ever publish, so each would pass validation here and
 * then fail at install time with a registry error rather than the clear message
 * this check exists to give. Leading zeros are rejected in the numeric
 * identifiers, and a prerelease is dot-separated identifiers that are each
 * either numeric-without-leading-zero or alphanumeric, which is what stops a
 * trailing dot.
 */
const EXACT_VERSION =
  /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*)(?:\.(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*))*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;

function numericEnv(name, fallback) {
  const raw = process.env[name];
  if (raw == null || raw === '') return fallback;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
}

function log(msg) {
  // stderr only — stdout is the MCP JSON-RPC channel and must not be polluted.
  process.stderr.write(`[token-optimizer/launch] ${msg}\n`);
}

/** Block the current thread for ms without spawning a process. */
function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/**
 * Given an installed package directory, return { entry, version } if it holds a
 * usable server, else null. `entry` is the absolute path to spawn with node.
 */
function pkgInfo(pkgDir) {
  const pkgJson = join(pkgDir, 'package.json');
  if (!existsSync(pkgJson)) return null;
  let manifest;
  try {
    manifest = JSON.parse(readFileSync(pkgJson, 'utf8'));
  } catch {
    return null;
  }
  const rel =
    (manifest.bin && (manifest.bin['token-optimizer-mcp'] || manifest.bin)) ||
    manifest.main ||
    'dist/server/index.js';
  const entry = join(pkgDir, typeof rel === 'string' ? rel : 'dist/server/index.js');
  return existsSync(entry) ? { entry, version: manifest.version || 'unknown' } : null;
}

/** Absolute path to the server entry inside a managed version dir, or null. */
function entryFor(versionDir) {
  return pkgInfo(join(versionDir, 'node_modules', PACKAGE))?.entry ?? null;
}

/**
 * SemVer precedence: 1 if a>b, -1 if a<b, 0 if equal.
 *
 * PRERELEASES RANK BELOW THEIR OWN RELEASE. Comparing the numeric components alone made 7.0.1 and
 * 7.0.1-beta.1 equal, so a plugin at the release was not newer than a runtime at its prerelease and
 * the upgrade was skipped. Identifiers compare per SemVer §11: numeric ones numerically, others
 * as ASCII, numeric below non-numeric, and a longer set of otherwise-equal identifiers wins.
 */
export function compareVersions(a, b) {
  const split = (value) => {
    const withoutBuild = String(value).split('+')[0]; // build metadata is ignored for precedence
    const dash = withoutBuild.indexOf('-');
    const core = dash === -1 ? withoutBuild : withoutBuild.slice(0, dash);
    const prerelease = dash === -1 ? '' : withoutBuild.slice(dash + 1);
    return {
      core: core.split('.').map((n) => parseInt(n, 10) || 0),
      pre: prerelease ? prerelease.split('.') : [],
    };
  };
  const left = split(a);
  const right = split(b);
  for (let i = 0; i < Math.max(left.core.length, right.core.length); i++) {
    const d = (left.core[i] || 0) - (right.core[i] || 0);
    if (d) return d > 0 ? 1 : -1;
  }
  if (!left.pre.length && !right.pre.length) return 0;
  if (!left.pre.length) return 1; // a release outranks any prerelease of it
  if (!right.pre.length) return -1;
  for (let i = 0; i < Math.max(left.pre.length, right.pre.length); i++) {
    const x = left.pre[i];
    const y = right.pre[i];
    if (x === undefined) return -1; // fewer identifiers ranks lower
    if (y === undefined) return 1;
    if (x === y) continue;
    const xNumeric = /^\d+$/.test(x);
    const yNumeric = /^\d+$/.test(y);
    if (xNumeric && yNumeric) return Number(x) > Number(y) ? 1 : -1;
    if (xNumeric !== yNumeric) return xNumeric ? -1 : 1; // numeric ranks below alphanumeric
    return x > y ? 1 : -1;
  }
  return 0;
}

/**
 * Highest-version copy already sitting in npm's npx cache, or null.
 *
 * The old plugin config launched via `npx -y ...@latest`, so essentially every
 * existing user already has a published copy cached here — which lets the very
 * first launch under the shim be instant instead of paying a synchronous install.
 * Computed from the default/env cache path (no `npm` spawn); any layout surprise
 * is swallowed and we simply fall through to a synchronous install.
 */
function findCachedEntry(wantVersion = null) {
  const cacheRoot =
    process.env.npm_config_cache ||
    (IS_WIN
      ? join(process.env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local'), 'npm-cache')
      : join(homedir(), '.npm'));
  const npxDir = join(cacheRoot, '_npx');
  let best = null;
  try {
    for (const hash of readdirSync(npxDir)) {
      const info = pkgInfo(join(npxDir, hash, 'node_modules', PACKAGE));
      if (!info) continue;
      // A PIN ASKS A DIFFERENT QUESTION THAN "what is newest here".
      // Returning only the highest version meant a cache holding both 9.9.9 and
      // 10.0.0 answered a 9.9.9 pin with 10.0.0, which the caller then declined
      // -- so an offline launch failed with the requested build already on disk.
      if (wantVersion) {
        if (info.version === wantVersion) return info;
        continue;
      }
      if (!best || compareVersions(info.version, best.version) > 0) best = info;
    }
  } catch {
    /* no npx cache dir — fall through */
  }
  return wantVersion ? null : best;
}

/** Resolve the currently-pointed entry, validating it exists. */
function currentEntry() {
  if (!existsSync(CURRENT_FILE)) return null;
  let version;
  try {
    version = readFileSync(CURRENT_FILE, 'utf8').trim();
  } catch {
    return null;
  }
  if (!version) return null;
  return entryFor(join(VERSIONS_DIR, version));
}

function atomicWrite(file, contents) {
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}`;
  writeFileSync(tmp, contents);
  renameSync(tmp, file);
}

/**
 * Give an installed version the old-layout paths that older hook copies and
 * launchers still name (see src/scripts/legacy-layout.mjs). Run as a child
 * because this install is synchronous; a version from before the root moved
 * under src/ has no such script and needs none. Best effort.
 */
function linkLegacyLayout(versionDir) {
  const pkgDir = join(versionDir, 'node_modules', PACKAGE);
  const script = join(pkgDir, 'src', 'scripts', 'legacy-layout.mjs');
  if (!existsSync(script)) return;
  try {
    spawnSync(process.execPath, [script, pkgDir], {
      stdio: 'ignore',
      windowsHide: true,
      timeout: 10_000,
    });
  } catch {
    /* the new paths still work; only older code misses the aliases */
  }
}

/**
 * Install PACKAGE@latest into a fresh, immutable versions/<v> dir and return its
 * entry path — WITHOUT flipping `current`. Returns null on any failure (offline,
 * registry down, install error) so callers fall back to what they already have.
 */
function installLatest(spec = 'latest') {
  mkdirSync(VERSIONS_DIR, { recursive: true });
  const staging = join(
    RUNTIME,
    `.install-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}`
  );
  mkdirSync(staging, { recursive: true });
  try {
    const invocation = npmInvocation([
      'install',
      `${PACKAGE}@${spec}`,
      '--prefix',
      staging,
      '--no-save',
      '--no-audit',
      '--no-fund',
      '--loglevel=error',
    ]);
    const res = spawnSync(invocation.command, invocation.args, {
      stdio: ['ignore', 'ignore', 'inherit'],
      env: process.env,
      windowsHide: true,
      ...invocation.options,
    });
    if (res.status !== 0) {
      log(`install failed (npm exit ${res.status ?? 'null'})`);
      safeRm(staging);
      return null;
    }
    const stagedEntry = entryFor(staging);
    if (!stagedEntry) {
      log('install produced no usable server entry');
      safeRm(staging);
      return null;
    }
    // Name the immutable version dir after the version we actually got.
    let version = 'unknown';
    try {
      version = JSON.parse(
        readFileSync(join(staging, 'node_modules', PACKAGE, 'package.json'), 'utf8')
      ).version;
    } catch {
      /* keep 'unknown' */
    }
    const versionDir = join(VERSIONS_DIR, version);
    if (existsSync(versionDir)) {
      // Another launch already produced this exact version — discard ours.
      safeRm(staging);
      linkLegacyLayout(versionDir);
      return entryFor(versionDir);
    }
    renameSync(staging, versionDir);
    // After the rename: a Windows junction made in staging would name the old path.
    linkLegacyLayout(versionDir);
    return entryFor(versionDir);
  } catch (err) {
    log(`install error: ${err?.message ?? err}`);
    safeRm(staging);
    return null;
  }
}

/**
 * How to run npm with these arguments.
 *
 * npm is `npm.cmd` on Windows, and Node refuses to spawn a .cmd directly. `shell: true` works but
 * concatenates the argument list unescaped, which Node now reports on every call (DEP0190). cmd.exe
 * is invoked explicitly instead, with every argument quoted here. Inside double quotes only `"` and
 * `%` still mean something to cmd, so an argument containing either (a runtime path with a `%` in
 * it, in practice) keeps the old shell route rather than being quoted wrongly.
 */
function npmInvocation(args) {
  if (!IS_WIN) return { command: NPM, args, options: {} };
  if (args.some((arg) => /["%\r\n]/.test(arg))) {
    return { command: NPM, args, options: { shell: true } };
  }
  // The command name stays UNQUOTED: cmd resolves %~dp0 inside a batch file invoked by a quoted
  // name found on PATH to the current directory, and npm.cmd finds npm-cli.js through %~dp0.
  const line = [NPM, ...args.map((arg) => `"${arg}"`)].join(' ');
  return {
    command: process.env.ComSpec || 'cmd.exe',
    args: ['/d', '/s', '/c', `"${line}"`],
    options: { windowsVerbatimArguments: true },
  };
}

function readJsonFile(file) {
  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

/** The version `current` names, or null. */
function currentVersion() {
  try {
    return readFileSync(CURRENT_FILE, 'utf8').trim() || null;
  } catch {
    return null;
  }
}

/**
 * The version of the plugin this shim ships in, or ''.
 *
 * A FLOOR, NOT A PIN (#393). The shim otherwise serves whatever `current` names and only moves
 * through the throttled background refresh, for the NEXT launch -- so updating the plugin left its
 * hooks running against the previous server for hours. `latest` stays the policy; the plugin's own
 * release is simply never served older than.
 */
function pluginVersion() {
  const manifest = readJsonFile(join(dirname(THIS_FILE), '.claude-plugin', 'plugin.json'));
  const version = String(manifest?.version ?? '').trim();
  return EXACT_VERSION.test(version) ? version : '';
}

function safeRm(p) {
  try {
    rmSync(p, { recursive: true, force: true });
  } catch {
    /* ignore */
  }
}

/**
 * Record that THIS shim is serving `version`, so a later refresh can see it.
 *
 * A RETENTION COUNT IS A GUESS; THIS IS THE ANSWER. Keeping the newest few
 * directories protects a session across one or two refreshes and then quietly
 * stops: on v1 -> v2 -> v3 the second refresh sees `prev` as v2, so the v1 a
 * server is still running from ages out and is deleted. Review caught that, and
 * it is the same defect as the original one, just delayed.
 *
 * Liveness is cheap after all -- `process.kill(pid, 0)` asks the OS whether a
 * pid exists, on every platform, without signalling it. The earlier comment
 * here claimed there was no such check; there is, and this uses it.
 */
function registerActiveVersion(version) {
  try {
    mkdirSync(ACTIVE_DIR, { recursive: true });
    // ATOMIC, because a reader runs concurrently. `writeFileSync` updates the
    // marker in place, so a refresh calling activeVersions() mid-write gets a
    // truncated file, fails to parse it, and DELETES it as corrupt -- and the
    // live shim only ever writes this once, so it never comes back. The
    // runtime it was protecting is then prunable for the rest of the session.
    // Review caught this. `atomicWrite` writes a temp file and renames, and a
    // rename is atomic.
    //
    // NOT COVERED BY A TEST, AND SAYING SO. Catching this would need a reader
    // to observe a half-written file, which is a genuine timing race and not
    // something a unit test can stage deterministically -- a mutation swapping
    // this back to writeFileSync survives the suite. What IS tested is the
    // consequence of the fix: the temp file this creates must not be mistaken
    // for a marker. The atomicity itself rests on rename being atomic.
    atomicWrite(
      join(ACTIVE_DIR, `${process.pid}.json`),
      JSON.stringify({ version, startedAt: Date.now() })
    );
  } catch {
    // Best effort. Failing to register costs retention, not correctness: the
    // version-count fallback still protects the common case.
  }
}

function unregisterActiveVersion() {
  safeRm(join(ACTIVE_DIR, `${process.pid}.json`));
}

/** True when a process with this pid exists (it is not signalled). */
function pidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    // EPERM means it exists but belongs to someone else -- still alive.
    return err?.code === 'EPERM';
  }
}

/**
 * Versions a managed launcher still names by path.
 *
 * A RUNTIME A LAUNCHER POINTS AT IS IN USE, WHETHER OR NOT ANYTHING IS RUNNING.
 * The `codex`/`claude` launchers in `~/.token-optimizer/bin`, the managed
 * shell-profile functions and Claude's hook commands embed one version's path
 * (`versions/7.3.0/.../scripts/run-client.mjs`). Repointing them is the job of
 * `repair-managed-install`, which only runs where its rollout is enabled -- so
 * on the stable channel a launcher written by 7.3.0 still named 7.3.0 when the
 * fourth newer runtime arrived, the retention count dropped 7.3.0, and every
 * `codex` launch then died on `Cannot find module ...\versions\7.3.0\...\
 * run-client.mjs`. Observed 2026-10-12 when 7.4.4 installed.
 *
 * Only paths of the runtime's own shape are read, so nothing else can pin a
 * directory; the overrides are the ones the installer and repair already use.
 */
function launcherVersions() {
  const pinned = new Set();
  const home = process.env.TOKEN_OPTIMIZER_HOME || join(homedir(), '.token-optimizer');
  const files = [];
  try {
    const bin = join(home, 'bin');
    for (const name of readdirSync(bin)) files.push(join(bin, name));
  } catch {
    // No managed launchers on this machine.
  }
  let profiles;
  try {
    profiles = process.env.TOKEN_OPTIMIZER_SHELL_PROFILES
      ? JSON.parse(process.env.TOKEN_OPTIMIZER_SHELL_PROFILES)
      : null;
  } catch {
    profiles = null;
  }
  if (!Array.isArray(profiles)) {
    const documents = [join(homedir(), 'Documents'), join(homedir(), 'OneDrive', 'Documents')];
    profiles = [
      join(homedir(), '.bashrc'),
      join(homedir(), '.bash_profile'),
      join(homedir(), '.bash_login'),
      join(homedir(), '.profile'),
      join(process.env.ZDOTDIR || homedir(), '.zshrc'),
      ...documents.flatMap((dir) =>
        ['PowerShell', 'WindowsPowerShell'].map((shell) =>
          join(dir, shell, 'Microsoft.PowerShell_profile.ps1')
        )
      ),
    ];
  }
  files.push(...profiles);
  files.push(
    process.env.TOKEN_OPTIMIZER_SETTINGS ||
      join(process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude'), 'settings.json')
  );

  const shape =
    /versions[\\/]+([^\\/"'\s]+)[\\/]+node_modules[\\/]+@ooples[\\/]+token-optimizer-mcp/g;
  for (const file of files) {
    try {
      if (statSync(file).size > 4 * 1024 * 1024) continue;
      for (const match of readFileSync(file, 'utf8').matchAll(shape)) pinned.add(match[1]);
    } catch {
      // Missing or unreadable: it pins nothing.
    }
  }
  return pinned;
}

/**
 * Versions that a live shim is currently serving.
 *
 * Also reaps its own stale markers, so a machine that has been rebooted or has
 * crashed sessions does not accumulate them forever. A marker is only trusted
 * for 30 days, which bounds the damage from pid reuse: a recycled pid could
 * otherwise pin a version indefinitely.
 */
function activeVersions() {
  const alive = new Set();
  const MAX_MARKER_AGE_MS = 30 * 24 * 60 * 60 * 1000;
  let names = [];
  try {
    names = readdirSync(ACTIVE_DIR);
  } catch {
    return alive;
  }
  for (const name of names) {
    const file = join(ACTIVE_DIR, name);

    // ONLY `<pid>.json` IS A MARKER. `atomicWrite` lands a `<pid>.json.tmp-...`
    // file in this same directory for an instant, and `Number.parseInt` reads
    // leading digits happily -- so a temp file would otherwise be treated as a
    // marker for that pid, and deleting it as unparseable would race the
    // rename that is about to consume it. A temp left behind by a crashed
    // write is swept once it is older than any marker would be trusted.
    if (!/^\d+\.json$/.test(name)) {
      try {
        if (Date.now() - statSync(file).mtimeMs > MAX_MARKER_AGE_MS) safeRm(file);
      } catch {
        /* vanished under us, which is the outcome we wanted anyway */
      }
      continue;
    }

    const pid = Number.parseInt(name, 10);
    let record;
    try {
      record = JSON.parse(readFileSync(file, 'utf8'));
    } catch {
      safeRm(file);
      continue;
    }
    const tooOld =
      !Number.isFinite(record?.startedAt) ||
      Date.now() - record.startedAt > MAX_MARKER_AGE_MS;
    if (!Number.isFinite(pid) || tooOld || !pidAlive(pid)) {
      safeRm(file);
      continue;
    }
    if (record?.version) alive.add(record.version);
  }
  return alive;
}

/** Best-effort single-flight lock via mkdir (atomic on all platforms). */
function acquireLock() {
  try {
    mkdirSync(LOCK_DIR); // throws if it already exists
    return true;
  } catch {
    // Stale-lock recovery: if the lock is older than 10 min, steal it.
    try {
      if (Date.now() - statSync(LOCK_DIR).mtimeMs > 10 * 60 * 1000) {
        safeRm(LOCK_DIR);
        mkdirSync(LOCK_DIR);
        return true;
      }
    } catch {
      /* ignore */
    }
    return false;
  }
}

function releaseLock() {
  safeRm(LOCK_DIR);
}

/**
 * How many version directories survive a prune, newest first.
 *
 * NOT ONE, WHICH IS WHAT IT USED TO BE. The header of this file promises that a
 * refresh "never mutates files a running server may still be lazy-require-ing",
 * and then this function deleted every directory except the newest -- including
 * the one a server is executing from right now. Deleting is the most extreme
 * mutation available, so the invariant was being broken by the very code that
 * documented it.
 *
 * The damage is invisible for almost everything. A running server has already
 * imported its eager modules, and those stay in memory, so the server keeps
 * answering normally. Only a path resolved at CALL time notices -- and the wiki
 * tools resolve one, importing hooks-core lazily through `coreUrl()`. Observed
 * 2026-08-28: a session that outlived one refresh got
 * `Cannot find module ...\\versions\\6.0.0\\...\\hooks-core\\wiki.mjs` from
 * every wiki_write call for the rest of the session, while every other tool
 * carried on fine. The whole knowledge-capture feature was dead and nothing
 * else looked wrong.
 *
 * The refresh interval is six hours, so an ordinary working session routinely
 * outlives one. Keeping three versions buys roughly eighteen hours of grace for
 * a few tens of megabytes of disk. It is a retention count rather than a
 * liveness check because there is no reliable, cheap way to ask "is a process
 * still running from this directory" across platforms -- and guessing wrong in
 * that direction deletes a live runtime again.
 *
 * A FLOOR OF TWO, NOT ONE. Retaining a single directory is never a coherent
 * setting here: a refresh prunes with the version it just INSTALLED, so keeping
 * exactly one deletes the version the live session is running from and puts the
 * original defect straight back. Review caught this -- the first cut floored at
 * one, and a test asserted that behaviour as if it were correct.
 */
const VERSIONS_TO_KEEP = Math.max(
  2,
  Math.floor(numericEnv('TOKEN_OPTIMIZER_RUNTIME_KEEP', 3))
);

/**
 * Delete stale version directories.
 *
 * `keepVersion` is what the next launch will use; `alsoKeep` is the version the
 * pointer named BEFORE this refresh, which is what any live session is still
 * executing from. Both are retained by NAME rather than left to the mtime
 * ordering, because those are the two that must survive and neither is
 * guaranteed to sort newest -- a reinstall can freshen an unrelated directory's
 * timestamp.
 *
 * Exported for tests; see VERSIONS_TO_KEEP for why it is not just "keep one".
 */
export function pruneOldVersions(keepVersion, alsoKeep = null) {
  try {
    const dirs = readdirSync(VERSIONS_DIR).map((name) => {
      let mtimeMs = 0;
      try {
        mtimeMs = statSync(join(VERSIONS_DIR, name)).mtimeMs;
      } catch {
        // Vanished from under us, or unreadable. Sorting it oldest is safe:
        // the worst case is that we decline to keep a directory we could not
        // even stat.
      }
      return { name, mtimeMs };
    });

    const present = new Set(dirs.map((entry) => entry.name));

    // ONLY NAMES THAT EXIST COUNT TOWARD RETENTION. `keep` used to take
    // `keepVersion` and `alsoKeep` unconditionally, so a stale `current`
    // pointer naming a directory that is not there consumed a retention slot
    // and the cleanup could then strip everything else. Review caught it.
    const keep = new Set();
    const reserve = (name) => {
      if (name && present.has(name)) keep.add(name);
    };

    // Every runtime a live shim is serving, first: this is the whole point.
    for (const version of activeVersions()) reserve(version);

    // Then the one the next launch will use, and the one the pointer named
    // before this refresh -- by name, since neither is guaranteed to sort
    // newest once a reinstall has freshened another directory's timestamp.
    reserve(keepVersion);
    reserve(alsoKeep);

    for (const { name } of [...dirs].sort((a, b) => b.mtimeMs - a.mtimeMs)) {
      if (keep.size >= VERSIONS_TO_KEEP) break;
      keep.add(name);
    }

    // And every runtime a managed launcher still names, running or not: a
    // launcher pointing at a deleted directory fails on every launch. Added
    // AFTER the count, not within it -- the count is the grace a live session
    // gets, and a launcher written months ago must not shrink that.
    for (const version of launcherVersions()) {
      if (present.has(version)) keep.add(version);
    }

    for (const { name } of dirs) {
      if (!keep.has(name)) safeRm(join(VERSIONS_DIR, name));
    }
  } catch {
    /* ignore */
  }
}

/**
 * Run `root`'s repair-managed-install, which moves launchers that name a
 * runtime version onto the stable forwarder. Best effort: a package without
 * the script (older than the forwarder) or a repair that fails leaves the
 * launchers as they were, and pruning still keeps every version they name.
 */
export function repairManagedLaunchers(root) {
  // `root` is whichever version was just installed: src/scripts since the root was
  // flattened under src/, scripts/ before it.
  const scripts = existsSync(join(root, 'src', 'scripts')) ? join(root, 'src', 'scripts') : join(root, 'scripts');
  const script = join(scripts, 'repair-managed-install.mjs');
  if (!existsSync(join(scripts, 'launch-current.mjs')) || !existsSync(script)) return false;
  try {
    const result = spawnSync(process.execPath, [script], {
      stdio: 'ignore',
      windowsHide: true,
      timeout: 120_000,
      // Launchers only: Claude's settings stay with the full repair and its rollout.
      env: { ...process.env, TOKEN_OPTIMIZER_REPAIR_SCOPE: 'launchers' },
    });
    return result.status === 0;
  } catch {
    return false;
  }
}

/** --refresh: install latest for NEXT launch, flip pointer, prune. */
function runRefresh() {
  if (!acquireLock()) return true; // another refresh is in flight
  try {
    const entry = installLatest();
    if (!entry) {
      // Offline or failed: keep the current pointer, and retry after REFRESH_RETRY_MS rather than
      // after a whole interval.
      atomicWrite(REFRESH_FAILED_FILE, JSON.stringify({ at: Date.now() }));
      return false;
    }
    atomicWrite(LAST_REFRESH_FILE, String(Date.now()));
    safeRm(REFRESH_FAILED_FILE);
    // entry === <VERSIONS_DIR>/<version>/node_modules/...; recover <version>.
    const version = entry
      .slice(VERSIONS_DIR.length + 1)
      .split(/[\\/]/)[0];
    const prev = existsSync(CURRENT_FILE)
      ? readFileSync(CURRENT_FILE, 'utf8').trim()
      : null;
    if (version !== prev) {
      atomicWrite(CURRENT_FILE, version);
      log(`refreshed runtime -> ${version} (was ${prev ?? 'none'})`);
    }
    // REPOINT THE MANAGED LAUNCHERS BEFORE PRUNING. A launcher written by an
    // older install names that version's run-client; the new package's repair
    // moves it to the stable forwarder that follows `current`, so it gets this
    // update instead of pinning the old one forever. It runs here on every
    // channel because nothing else would: the server-side repair is a beta
    // rollout, and a stable launcher stayed on 7.3.0 until 7.3.0 was pruned
    // under it. The repair edits only launchers it can prove it wrote.
    repairManagedLaunchers(join(VERSIONS_DIR, version, 'node_modules', PACKAGE));
    // `prev` is what a live session is still running from, so it is named
    // explicitly rather than trusted to be among the newest by mtime.
    pruneOldVersions(version, prev);
    return true;
  } finally {
    releaseLock();
  }
}

function refreshDueNow() {
  if (REFRESH_INTERVAL_MS === 0) return true;
  // THE FAILURE DECIDES ON ITS OWN. Falling through to the success stamp meant a refresh that
  // succeeded an hour ago and failed a minute later waited the whole interval from the SUCCESS,
  // so the short retry never applied when it was needed most.
  const failedAt = Number(readJsonFile(REFRESH_FAILED_FILE)?.at);
  if (Number.isFinite(failedAt)) return Date.now() - failedAt >= REFRESH_RETRY_MS;
  try {
    const last = Number(readFileSync(LAST_REFRESH_FILE, 'utf8').trim());
    if (Number.isFinite(last)) return Date.now() - last >= REFRESH_INTERVAL_MS;
  } catch {
    /* no record yet */
  }
  return true;
}

/**
 * --install-version <v>: install exactly <v> and make it current unless something newer already is.
 *
 * Runs detached from a launch that found the plugin newer than its runtime. Waits for the refresh
 * lock rather than giving up, because a background `latest` refresh holding it is common right
 * after a release. Returns false, and records the failure, when <v> cannot be installed.
 */
function runInstallVersion(version) {
  if (!EXACT_VERSION.test(version)) {
    log(`--install-version needs an exact version (got "${version}")`);
    return false;
  }
  let locked = false;
  for (let i = 0; i < 240 && !locked; i++) {
    locked = acquireLock();
    if (!locked) sleepSync(500);
  }
  if (!locked) {
    log(`could not install ${version}: another install held the runtime lock for two minutes`);
    return false;
  }
  try {
    const prev = currentVersion();
    let entry = entryFor(join(VERSIONS_DIR, version));
    if (!entry) {
      entry = installLatest(version);
      const installed = pkgInfo(join(VERSIONS_DIR, version, 'node_modules', PACKAGE));
      if (!entry || installed?.version !== version) {
        atomicWrite(FLOOR_FAILED_FILE, JSON.stringify({ version, at: Date.now() }));
        log(`could not install plugin version ${version}; serving ${prev ?? 'nothing newer'} for now`);
        return false;
      }
    }
    safeRm(FLOOR_FAILED_FILE);
    if (!prev || compareVersions(version, prev) > 0) {
      atomicWrite(CURRENT_FILE, version);
      log(`runtime -> ${version} to match the plugin (was ${prev ?? 'none'})`);
    }
    pruneOldVersions(currentVersion() ?? version, prev);
    return true;
  } finally {
    releaseLock();
  }
}

/**
 * Make the runtime at least the plugin's own version and return the entry to serve, or null.
 *
 * An already-installed copy is adopted at once. Otherwise the install runs DETACHED. When `fallback`
 * (the runtime already installed) is servable this launch returns null at once and serves it: the
 * MCP handshake must not wait on npm (see PLUGIN_UPGRADE_WAIT_MS). Only a launch with nothing to
 * serve waits up to PLUGIN_UPGRADE_WAIT_MS: in time, the new server is served now; too slow or
 * impossible (not on npm yet, offline), the caller's own fallbacks run, and an impossible install is
 * recorded so later launches do not each wait for it again.
 */
function ensurePluginVersion(version, { fallback = null } = {}) {
  const versionDir = join(VERSIONS_DIR, version);
  const installed = entryFor(versionDir);
  if (installed) {
    const prev = currentVersion();
    if (!prev || compareVersions(version, prev) > 0) {
      atomicWrite(CURRENT_FILE, version);
      log(`runtime -> ${version} to match the plugin (was ${prev ?? 'none'})`);
    }
    return installed;
  }

  const failure = readJsonFile(FLOOR_FAILED_FILE);
  if (failure?.version === version && Date.now() - Number(failure.at) < PLUGIN_UPGRADE_RETRY_MS) {
    return null;
  }

  const cached = findCachedEntry(version);
  const startedAt = Date.now();
  try {
    const child = spawn(process.execPath, [THIS_FILE, '--install-version', version], {
      detached: true,
      stdio: 'ignore',
      env: process.env,
      windowsHide: true,
    });
    child.unref();
  } catch (err) {
    log(`could not start installing plugin version ${version}: ${err?.message ?? err}`);
    return cached?.entry ?? null;
  }
  if (cached) {
    log(`plugin ${version}: serving the npx-cached copy while the runtime installs it`);
    return cached.entry;
  }

  if (fallback) {
    log(`plugin ${version} is newer than the runtime; installing it in the background ` +
      `(serving ${currentVersion() ?? 'the installed runtime'} now, ${version} from the next launch)`);
    return null;
  }

  log(`plugin ${version} is newer than the runtime; installing it...`);
  while (Date.now() - startedAt < PLUGIN_UPGRADE_WAIT_MS) {
    sleepSync(250);
    const entry = entryFor(versionDir);
    if (entry && currentVersion() === version) return entry;
    const failed = readJsonFile(FLOOR_FAILED_FILE);
    if (failed?.version === version && Number(failed.at) >= startedAt) {
      log(`plugin ${version} could not be installed (not published yet, or offline); ` +
        `serving ${currentVersion() ?? 'the previous runtime'} and retrying later`);
      return null;
    }
  }
  log(`plugin ${version} is still installing; it will be served from the next launch`);
  return null;
}

/** Fire a detached background refresh that outlives this process. */
function spawnBackgroundRefresh() {
  if (!refreshDueNow()) return;
  try {
    const child = spawn(process.execPath, [THIS_FILE, '--refresh'], {
      detached: true,
      stdio: 'ignore',
      env: process.env,
      windowsHide: true,
    });
    child.unref();
  } catch (err) {
    log(`could not start background refresh: ${err?.message ?? err}`);
  }
}

/**
 * Re-check, every REFRESH_RECHECK_MS while the server runs, whether a background refresh is due.
 *
 * Each tick is one stat of the throttle files; the registry is asked only when the refresh interval
 * has passed, exactly as at launch. The serving process is untouched -- a refresh installs into a new
 * versions/<v> dir and flips `current`, which the hooks and the NEXT launch pick up. The timer is
 * unref'd, so it never keeps the launcher alive after its server exits.
 */
export function startPeriodicRefresh({
  intervalMs = REFRESH_RECHECK_MS,
  refresh = spawnBackgroundRefresh,
  every = setInterval,
} = {}) {
  if (!(intervalMs > 0) || PINNED_VERSION) return null;
  const timer = every(refresh, boundedDelay(intervalMs));
  timer?.unref?.();
  return timer;
}

// The longest delay a Node timer honours. Above it Node fires after 1 ms instead,
// so an interval of a month became a stat every millisecond and, while a refresh
// was due, a child spawn per tick (review, #537).
export const MAX_TIMER_MS = 2 ** 31 - 1;

/** A delay Node will actually wait: capped at MAX_TIMER_MS, never the 1 ms fallback. */
export function boundedDelay(ms) {
  return Math.min(ms, MAX_TIMER_MS);
}

// How often a live launcher re-stamps its active marker. Well under the 30-day age
// past which activeVersions() distrusts a marker.
const MARKER_RENEW_MS = 24 * 60 * 60 * 1000;

/**
 * Keep this launcher's active marker fresh for as long as it serves.
 *
 * activeVersions() distrusts a marker older than 30 days, to bound pid reuse: a
 * recycled pid would otherwise pin a version forever. A launcher that really is
 * alive that long lost its protection, and once periodic refreshes installed
 * enough newer versions, the pruner could delete the runtime it was serving --
 * lazy-loaded modules then failed for the rest of the session (review, #537).
 * Renewal comes from the live process itself, which a recycled pid never does,
 * so the pid-reuse bound still holds. Its own timer, so disabling the refresh
 * re-check does not disable it.
 */
export function startMarkerRenewal(version, { every = setInterval, renew = registerActiveVersion } = {}) {
  if (!version) return null;
  const timer = every(() => renew(version), MARKER_RENEW_MS);
  timer?.unref?.();
  return timer;
}

// Where a native crash of the server is recorded, for the hooks' SessionStart notice to read.
// The name is shared with src/hooks-core/server-crash.mjs.
const SERVER_CRASH_FILE = join(RUNTIME, '.server-crash.json');

/** Node releases whose better-sqlite3 13 binding crashes opening a database (bisected, win32-x64). */
export function nodeBelowSqliteFloor(version) {
  const [major, minor] = String(version).split('.').map(Number);
  return major === 22 && minor < 14;
}

/**
 * Whether a server exit was a crash in native code rather than a JavaScript error.
 *
 * Windows reports an access violation as exit code 0xC0000005 with no signal; POSIX reports
 * SIGSEGV / SIGBUS / SIGILL / SIGABRT, or 128 + the signal number when a shell sits between.
 */
export function isNativeCrash(code, signal) {
  if (signal) return /^SIG(SEGV|BUS|ILL|ABRT)$/.test(signal);
  if (code == null) return false;
  const unsigned = code >>> 0;
  // NTSTATUS errors only: 0xC0000000-0xCFFFFFFF. `process.exit(-1)` arrives as
  // 0xFFFFFFFF and is an ordinary exit, not a crash.
  // ...except 0xC000013A, STATUS_CONTROL_C_EXIT: a console process ended by
  // Ctrl+C, which is the user stopping it, not a crash (review).
  const ntstatus = unsigned >= 0xc0000000 && unsigned <= 0xcfffffff && unsigned !== 0xc000013a;
  return ntstatus || code === 134 || code === 135 || code === 132 || code === 139;
}

/**
 * Record a native crash, or clear the record after a clean exit.
 *
 * Claude Code shows a server that dies during startup only as "Connection closed", and the
 * session's hooks keep advertising its tools. Measured 2026-10-30 on one Windows machine: every
 * session for five weeks (38 failed starts, 0 calls) lost the server because better-sqlite3 13.0.3
 * crashes with 0xC0000005 when it opens a database under Node 22.2.0 through 22.13.x; 22.14.0
 * and later open it. The record carries the Node version, so the hooks can say what to change and
 * stop saying it once Node is upgraded.
 */
function noteServerExit(code, signal, served) {
  try {
    if (isNativeCrash(code, signal)) {
      const exit = signal || `0x${(code >>> 0).toString(16).toUpperCase()}`;
      log(
        `server crashed in native code (${exit}) under Node ${process.versions.node} on ` +
          `${process.platform}-${process.arch}.` +
          (nodeBelowSqliteFloor(process.versions.node)
            ? ' Its SQLite binding needs Node 22.14.0 or newer; upgrade Node to restore the server.'
            : '')
      );
      atomicWrite(
        SERVER_CRASH_FILE,
        JSON.stringify({
          node: process.versions.node,
          platform: `${process.platform}-${process.arch}`,
          version: served,
          exit,
          at: new Date().toISOString(),
        })
      );
    } else if (code === 0 && !signal) {
      safeRm(SERVER_CRASH_FILE);
    }
  } catch {
    // Diagnostics must never change how the launcher exits.
  }
}

// How long a server must stay up before an earlier crash record is cleared.
// The recorded crashes happened within about a second of launch, and the
// SessionStart that reads the record runs at that same moment -- clearing at
// spawn would erase the notice for exactly the session it was written for.
export const CRASH_CLEAR_AFTER_MS = 15_000;

/**
 * A server that survives startup has replaced the one that crashed, so the
 * crash record is cleared (review: a long-lived replacement never reaches the
 * clean-exit branch). A later native crash writes a new record.
 */
export function clearCrashWhenSurvived(child, { after = CRASH_CLEAR_AFTER_MS, file = SERVER_CRASH_FILE } = {}) {
  const timer = setTimeout(() => {
    if (child.exitCode === null && child.signalCode === null) safeRm(file);
  }, after);
  timer.unref?.();
  child.once?.('exit', () => clearTimeout(timer));
  return timer;
}

/** Spawn the server, forwarding stdio, signals, and exit code. */
function runServer(entry) {
  // Announce which runtime this shim is serving BEFORE the server starts, so a
  // refresh that fires immediately afterwards can already see it.
  const served = entry.startsWith(VERSIONS_DIR)
    ? entry.slice(VERSIONS_DIR.length + 1).split(/[\\/]/)[0]
    : null;
  if (served) {
    registerActiveVersion(served);
    startMarkerRenewal(served);
    process.on('exit', unregisterActiveVersion);
  }

  const child = spawn(process.execPath, [entry], {
    stdio: 'inherit',
    env: process.env,
  });
  clearCrashWhenSurvived(child);
  startPeriodicRefresh();
  const forward = (sig) => {
    try {
      child.kill(sig);
    } catch {
      /* child already gone */
    }
  };
  process.on('SIGINT', () => forward('SIGINT'));
  process.on('SIGTERM', () => forward('SIGTERM'));
  process.on('SIGHUP', () => forward('SIGHUP'));
  child.on('exit', (code, signal) => {
    noteServerExit(code, signal, served);
    if (signal) {
      // Re-raise so our exit reflects the child's signal death.
      process.kill(process.pid, signal);
    } else {
      process.exit(code ?? 0);
    }
  });
  child.on('error', (err) => {
    log(`failed to spawn server: ${err?.message ?? err}`);
    process.exit(1);
  });
}

/**
 * Installs exactly PINNED_VERSION and returns its entry, or null.
 *
 * VERIFIES WHAT ARRIVED rather than trusting the spec: npm can resolve a spec
 * to a different manifest version, and writing PINNED_VERSION into `current`
 * without checking would make the marker claim a version that is not what sits
 * in the directory. The caller must hold the lock.
 */
function installPinnedVersion() {
  const entry = installLatest(PINNED_VERSION);
  if (!entry) return null;

  const installed = pkgInfo(
    join(VERSIONS_DIR, PINNED_VERSION, 'node_modules', PACKAGE)
  );
  if (installed?.version !== PINNED_VERSION) {
    log(
      `install of ${PACKAGE}@${PINNED_VERSION} produced version ` +
        `${installed?.version ?? 'unknown'}; refusing to serve it`
    );
    return null;
  }

  atomicWrite(CURRENT_FILE, PINNED_VERSION);
  return entry;
}

function main() {
  // Ensure the runtime dir exists BEFORE anything else — runRefresh's lock is a
  // mkdir of RUNTIME/.refresh.lock, which fails (and silently no-ops the refresh)
  // if RUNTIME does not exist yet. This matters for a standalone/cron `--refresh`
  // on a cold machine, where nothing else has created RUNTIME first.
  mkdirSync(RUNTIME, { recursive: true });

  if (process.argv.includes('--refresh')) {
    // An explicit refresh reports failure, so scripts and schedulers can see it.
    if (!runRefresh()) process.exitCode = 1;
    return;
  }

  const installIndex = process.argv.indexOf('--install-version');
  if (installIndex !== -1) {
    if (!runInstallVersion(String(process.argv[installIndex + 1] ?? ''))) process.exitCode = 1;
    return;
  }

  // A PIN SHORT-CIRCUITS EVERY OTHER SOURCE. Deliberately ahead of `current`
  // and of the npx cache, because both of those are exactly what a pin exists
  // to overrule, and no background refresh is started: a refresh's job is to
  // move off the version being served, which is what the pin forbids.
  if (PINNED_VERSION) {
    let pinned = entryFor(join(VERSIONS_DIR, PINNED_VERSION));

    if (!pinned) {
      // The npx cache is acceptable only when it happens to hold the pinned
      // version. Serving its newest copy is the unpinned behaviour, and is the
      // bug this branch exists to prevent.
      const cached = findCachedEntry(PINNED_VERSION);
      if (cached) pinned = cached.entry;
    }

    // A PIN MUST BE AN EXACT VERSION, checked before anything is installed.
    // `npm install <pkg>@<spec>` also accepts ranges, dist-tags and aliases,
    // and those resolve to whatever the registry decides -- so `^9.0.0` or
    // `latest` would install one version while this code recorded the spec
    // string as though it were the version. A pin whose value cannot be
    // verified afterwards is not a pin.
    if (!EXACT_VERSION.test(PINNED_VERSION)) {
      log(
        `TOKEN_OPTIMIZER_VERSION must be an exact version like 6.0.2, ` +
          `not a range, dist-tag or alias (got "${PINNED_VERSION}"). ` +
          `Unset it to track latest.`
      );
      process.exit(1);
    }

    if (!pinned) {
      log(`pinned to ${PINNED_VERSION}; installing that exact version…`);

      // RETRY THE LOCK, do not merely wait for the directory. The lock is
      // shared with `runRefresh()`, which installs `latest` rather than this
      // pin -- so a launch that only watched VERSIONS_DIR would sit through its
      // entire budget and exit, even though the lock became free seconds in and
      // the refresh was never going to produce the pinned version. Each pass
      // therefore tries the lock first, and also notices a directory that
      // another pinned launch may have produced in the meantime.
      for (let i = 0; i < 120 && !pinned; i++) {
        if (acquireLock()) {
          try {
            pinned = installPinnedVersion();
          } finally {
            releaseLock();
          }
          break; // we held the lock and attempted the install; that is the answer
        }
        pinned = entryFor(join(VERSIONS_DIR, PINNED_VERSION));
        if (pinned) break;
        sleepSync(500);
      }
    }

    if (!pinned) {
      // FAIL LOUDLY RATHER THAN FALLING BACK. Someone who pinned a version and
      // silently got a different one is worse off than someone who got an
      // error: the whole point of the pin is knowing what ran.
      log(
        `could not obtain pinned version ${PINNED_VERSION}. ` +
          `Unset TOKEN_OPTIMIZER_VERSION to track latest, or install it once: ` +
          `npx -y ${PACKAGE}@${PINNED_VERSION}`
      );
      process.exit(1);
    }

    runServer(pinned);
    return;
  }

  const floor = pluginVersion();
  if (floor) {
    const served = currentVersion();
    const servable = currentEntry();
    if (!served || !servable || compareVersions(floor, served) > 0) {
      const upgraded = ensurePluginVersion(floor, { fallback: servable });
      if (upgraded) {
        spawnBackgroundRefresh();
        runServer(upgraded);
        return;
      }
    }
  }

  let entry = currentEntry();
  if (entry) {
    // Fast path: serve immediately from the managed runtime, update in background.
    spawnBackgroundRefresh();
    runServer(entry);
    return;
  }

  // First run (or wiped/corrupt runtime): if a copy already exists in the npx
  // cache — which every user of the old npx-based config has — serve it instantly
  // and populate the managed runtime in the background. @latest freshness is kept:
  // the background refresh installs latest for the next launch. This is the ONLY
  // thing standing between a brand-new install and a fast first start.
  const cached = findCachedEntry();
  if (cached) {
    log(
      `first run: serving npx-cached ${cached.version}; ` +
        'populating managed runtime in the background'
    );
    spawnBackgroundRefresh();
    runServer(cached.entry);
    return;
  }

  // Truly cold (nothing cached anywhere): install synchronously, then serve.
  log('no cached server; installing latest (one-time)…');
  if (acquireLock()) {
    try {
      entry = installLatest();
      if (entry) {
        const version = entry.slice(VERSIONS_DIR.length + 1).split(/[\\/]/)[0];
        atomicWrite(CURRENT_FILE, version);
        atomicWrite(LAST_REFRESH_FILE, String(Date.now()));
      } else {
        atomicWrite(REFRESH_FAILED_FILE, JSON.stringify({ at: Date.now() }));
      }
    } finally {
      releaseLock();
    }
  } else {
    // Someone else is installing; wait briefly for them to publish `current`.
    for (let i = 0; i < 120 && !entry; i++) {
      sleepSync(500);
      entry = currentEntry();
    }
  }

  if (!entry) {
    log(
      'could not obtain a server (offline with an empty cache?). ' +
        `Try once: npx -y ${PACKAGE}@latest`
    );
    process.exit(1);
  }
  runServer(entry);
}

// IMPORTABLE FOR TESTS, AND DELIBERATELY FAIL-OPEN. Anything other than an
// explicit opt-out still calls main(), so if this check is ever wrong the shim
// launches a server anyway. The alternative -- detecting whether this file is
// the entry point -- fails in the other direction: one bad comparison and the
// launcher silently does nothing, which means no MCP server at all.
if (process.env.TOKEN_OPTIMIZER_LAUNCH_IMPORT_ONLY !== '1') {
  main();
}
