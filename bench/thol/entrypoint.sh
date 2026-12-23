#!/usr/bin/env bash
# THOL rig entrypoint. Modes: selftest | calibrate | campaign | report | shell
#
# Everything that must be true before a single dollar of inference is spent
# happens in prepare(): credentials in place, our manifests registered,
# fixtures generated deterministically, verifiers passing. runner.py selftest
# is the gate -- it proves each verifier awards no credit on an empty
# workspace, which is what stops a broken task silently scoring every arm the
# same.

set -euo pipefail

MODE="${1:-selftest}"
shift || true

# The installed package under test. Top-level rather than set inside prepare(),
# so a function that runs after it cannot depend on that ordering.
PKG=/usr/local/lib/node_modules/@ooples/token-optimizer-mcp

log() { printf '\n\033[1;36m>> %s\033[0m\n' "$*"; }
die() { printf '\n\033[1;31m!! %s\033[0m\n' "$*" >&2; exit 1; }

prepare() {
  log "Authenticating"
  if [ -f /auth/credentials.json ]; then
    mkdir -p "$HOME/.claude"
    cp /auth/credentials.json "$HOME/.claude/.credentials.json"
    chmod 600 "$HOME/.claude/.credentials.json"
    # runner.py copies this file into every throwaway sandbox HOME
    # (runner.py:129), which is what makes subscription auth survive isolation.
    echo "   subscription credentials staged for sandbox copy"
  elif [ -n "${ANTHROPIC_API_KEY:-}" ]; then
    echo "   using ANTHROPIC_API_KEY from environment"
  else
    die "No auth. Mount a trimmed credentials file at /auth/credentials.json or set ANTHROPIC_API_KEY."
  fi

  # EVERY DECLARED MODE MUST BE ONE THE PACKAGED BUILD RECOGNISES.
  #
  # `mode()` maps an unrecognised value to the default, silently. So an arm
  # pinning a posture the build predates does not fail -- it quietly measures
  # the default, two arms become identical, and the campaign produces a
  # meaningless comparison that looks exactly like a real one. Verified: a
  # master-based image resolved TOKEN_OPTIMIZER_MODE=assist to `enforce`.
  #
  # Cheap to check, and the failure it prevents is otherwise invisible.
  log "Provenance of the build under test"
  if [ -f /opt/optimizer-provenance.json ]; then
    node -e "
      const p = require('/opt/optimizer-provenance.json');
      console.log('   tree    ' + p.tree + (p.dirty ? '  (DIRTY working tree)' : ''));
      console.log('   head    ' + p.head + '  on ' + p.branch);
      console.log('   version ' + p.version);
    "
  else
    die "no provenance record in the image; a result that cannot be attributed to a tree is not evidence. Rebuild with 'npm run bench:build'."
  fi

  # ASSERT CAPABILITY, NOT PROVENANCE.
  #
  # Recording the tree says WHAT was built; it does not say the build behaves as
  # an arm assumes. Those are different failures and both are silent: `mode()`
  # maps an unrecognised value to the default, and a graph "disabled" by a
  # variable the build predates simply stays on. Either produces two arms that
  # differ only in their name, and a campaign that looks real and means nothing.
  #
  # So each arm's declared configuration is EXERCISED against the packaged build
  # rather than assumed from the branch it came from. That is why waiting for a
  # merge was the wrong instrument: merge status is a proxy for behaviour, and
  # this checks the behaviour directly.
  log "Asserting every arm's declared capability against the packaged build"
  for manifest in /home/bench/manifests/*/manifest.json; do
    arm="$(basename "$(dirname "$manifest")")"

    # A VERSION PIN THAT IS NOT THE SEEDED BUILD MEASURES SOMETHING ELSE.
    # launch.mjs serves TOKEN_OPTIMIZER_VERSION exactly, installing it from npm
    # when the runtime does not hold it -- so a stale pin quietly benchmarks an
    # old release instead of the packaged tree (the mcp arm pinned 7.1.0 long
    # after releases reached 7.10.0). And an MCP command naming a path the
    # package no longer ships starts no server at all.
    seeded="$(cat "$TOKEN_OPTIMIZER_RUNTIME/current" 2>/dev/null || true)"
    pins="$(node -e "
      const m=require('$manifest');
      const v=new Set([m.settings?.env?.TOKEN_OPTIMIZER_VERSION,
        ...Object.values(m.mcp?.mcpServers||{}).map(s=>s.env?.TOKEN_OPTIMIZER_VERSION)].filter(Boolean));
      process.stdout.write([...v].join(' '));")"
    for pin in $pins; do
      [ "$pin" = "$seeded" ] || die "arm $arm pins TOKEN_OPTIMIZER_VERSION=$pin but the runtime is seeded with '$seeded'. launch.mjs would install $pin from npm and the arm would measure that release, not the packaged tree. Pin $seeded, or build with --build-arg OPTIMIZER_VERSION=$pin."
    done
    for path in $(node -e "
      const m=require('$manifest');
      const a=Object.values(m.mcp?.mcpServers||{}).flatMap(s=>s.args||[]).filter(x=>x.startsWith('/'));
      process.stdout.write(a.join(' '));"); do
      [ -f "$path" ] || die "arm $arm starts its MCP server from $path, which the packaged build does not ship. That arm would run with no server."
    done
    # Resolve the same absolute Node entry points as the hook runner before
    # spending a turn. A missing PreToolUse hook silently disables enforcement.
    node -e "
      const fs = require('node:fs');
      const m = require('$manifest');
      for (const group of Object.values(m.settings?.hooks || {}).flat()) {
        for (const hook of group.hooks || []) {
          const command = hook.command || '';
          if (!command.includes('$PKG/')) continue;
          const file = command.split(String.fromCharCode(34))[1];
          if (!file?.startsWith('$PKG/') || !fs.statSync(file).isFile())
            throw new Error('Missing hook for $arm: ' + command);
        }
      }" || die "arm $arm declares an unavailable optimizer hook"
    [ -z "$pins" ] || echo "   $arm: version pin $pins is the seeded build"

    want="$(node -e "const m=require('$manifest');process.stdout.write(m.settings?.env?.TOKEN_OPTIMIZER_MODE||'')")"
    if [ -n "$want" ]; then
      got="$(TOKEN_OPTIMIZER_MODE="$want" node --input-type=module -e "
        const p = await import('file://$PKG/src/hooks-core/policy.mjs');
        process.stdout.write(p.mode());
      ")"
      [ "$got" = "$want" ] || die "arm $arm declares TOKEN_OPTIMIZER_MODE=$want but the packaged build resolves it to '$got'. That arm would silently measure '$got'. Build from a tree that supports '$want'."
      echo "   $arm: mode=$want resolves correctly"
    fi

    # The graph switch cannot be checked by resolving a name -- an export can
    # exist and gate nothing -- so this exercises the writers and counts what
    # reaches disk.
    nograph="$(node -e "const m=require('$manifest');process.stdout.write(m.settings?.env?.TOKEN_OPTIMIZER_WIKI_DISABLED||'')")"
    if [ -n "$nograph" ]; then
      wrote="$(TOKEN_OPTIMIZER_WIKI_DISABLED="$nograph" node --input-type=module -e "
        import { mkdtempSync, readdirSync } from 'node:fs';
        import { join } from 'node:path';
        import { tmpdir } from 'node:os';
        const dir = mkdtempSync(join(tmpdir(), 'nograph-'));
        const w = await import('file://$PKG/src/hooks-core/wiki.mjs');
        w.putNode(dir, { kind: 'file', key: '/tmp/a.ts', hash: 'x', bytes: 1 });
        w.putEdge(dir, 'a', 'related', 'b');
        process.stdout.write(String(readdirSync(dir).length));
      " 2>/dev/null || echo "error")"
      [ "$wrote" = "0" ] || die "arm $arm declares TOKEN_OPTIMIZER_WIKI_DISABLED=$nograph but the packaged build still wrote $wrote graph file(s). That arm would measure a graph that is running. Build from a tree that supports it."
      echo "   $arm: graph gate is inert"
    fi

    # THE PROXY IS THE WORST OF THESE TO GET WRONG, because its failure is
    # total and silent from the rig's side. An arm points ANTHROPIC_BASE_URL at
    # a local port; if the packaged build has no proxy to put there, every
    # request in that arm hits a closed port, every task fails, and the result
    # reads as "the compressor destroys task outcome" rather than "there was no
    # compressor". So this starts the packaged CLI against a loopback stand-in
    # and asserts a request body actually arrived.
    wantproxy="$(node -e "const m=require('$manifest');process.stdout.write(m.settings?.env?.TOKEN_OPTIMIZER_PROXY||'')")"
    if [ -n "$wantproxy" ]; then
      [ -f "$PKG/dist/proxy/cli.js" ] || die "arm $arm declares TOKEN_OPTIMIZER_PROXY=$wantproxy but the packaged build has no dist/proxy/cli.js. Every request in that arm would hit a closed port. Build from a tree that ships the proxy command."
      node --input-type=module -e "
        import { createServer } from 'node:http';
        import { spawn } from 'node:child_process';
        import { once } from 'node:events';

        let seen = 0;
        const upstream = createServer((req, res) => {
          req.resume();
          req.on('end', () => { seen += 1; res.writeHead(200).end('{}'); });
        });
        await new Promise((r) => upstream.listen(0, '127.0.0.1', r));
        const to = 'http://127.0.0.1:' + upstream.address().port;

        const child = spawn(process.execPath, ['$PKG/dist/proxy/cli.js', '--upstream', to, '--quiet']);
        // EVERY EXIT PATH TEARS DOWN. This probe runs BEFORE the first task, and a
        // leaked child or a still-listening upstream keeps node's event loop alive:
        // the probe would then hang forever rather than fail, taking the whole
        // campaign with it and printing nothing that says why. The previous form
        // only tore down on the success path, which is the one path that did not
        // need it.
        try {
          let out = '';
          child.stdout.setEncoding('utf8');
          const url = await new Promise((resolve, reject) => {
            const timer = setTimeout(() => reject(new Error('the proxy printed no URL within 15s')), 15000);
            // NEWLINE BY CODE POINT, not as an escape. This snippet sits inside a
            // double-quoted shell string in a file that was itself written by a
            // script: a two-character escape here had to survive two layers, and it
            // did not -- it arrived as a real line break, leaving an unterminated
            // string literal that node rejected. The assertion around it then reported
            // that the packaged build could not start a proxy, which was true of
            // the probe rather than of the build.
            const EOL = String.fromCharCode(10);
            child.stdout.on('data', (c) => {
              out += c;
              if (out.includes(EOL)) { clearTimeout(timer); resolve(out.split(EOL)[0].trim()); }
            });
            child.on('exit', (code) => { clearTimeout(timer); reject(new Error('the proxy exited with ' + code)); });
          });

          const response = await fetch(url + '/v1/messages', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ model: 'probe', messages: [{ role: 'user', content: 'probe' }] }),
            // A proxy that accepts the connection and then stalls is a real
            // failure mode, and fetch has no deadline of its own.
            signal: AbortSignal.timeout(15000),
          });
          if (!response.ok) throw new Error('the proxy answered ' + response.status);
          if (seen !== 1) throw new Error('the request never reached the upstream');

        } finally {
          // ONLY WAIT ON A CHILD THAT IS STILL RUNNING. The commonest failure here
          // is a proxy that dies at startup, and 'exit' has then already fired --
          // awaiting it again waits for an event that will never come, so the whole
          // teardown sat on the 5s fallback before reporting a failure it knew
          // about immediately. Measured: 5.2s before this check, 0.35s after.
          if (child.exitCode === null && child.signalCode === null) {
            // SIGTERM first, because the proxy installs a handler that closes its
            // sockets; SIGKILL only if it does not take it, so a wedged child
            // cannot hold the probe open either.
            child.kill('SIGTERM');
            // The loser of this race is CLEARED, not abandoned: a pending 5s timer
            // is itself something that holds the event loop open, which is the very
            // thing this block exists to prevent.
            let nudge;
            await Promise.race([
              once(child, 'exit'),
              new Promise((r) => { nudge = setTimeout(r, 5000); }),
            ]);
            clearTimeout(nudge);
            if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
          }
          upstream.close();
          upstream.closeAllConnections?.();
        }
      " || die "arm $arm declares TOKEN_OPTIMIZER_PROXY=$wantproxy but the packaged build could not start a proxy and forward one request through it. That arm would send every request to a closed port."
      echo "   $arm: the packaged proxy starts and forwards"
    fi
  done

  log "Registering our manifests in the THOL competitor registry"
  for d in /home/bench/manifests/*/; do
    name="$(basename "$d")"
    mkdir -p "$THOL_HOME/competitors/$name"
    # The WHOLE directory, not just manifest.json: an arm may ship files its
    # setup_commands install (cto-patched carries its patched hooks), and
    # runner.py resolves config_files/claude_md_file against this directory.
    cp -R "$d." "$THOL_HOME/competitors/$name/"
    echo "   + $name"
  done

  cd "$THOL_HOME"

  # Persist the results DB and per-run artifacts outside the container, or a
  # --rm run throws away everything it just paid for. runner.py resumes from
  # results.sqlite, so this is also what makes the campaign restartable after
  # a credential expiry or an interrupted segment.
  #
  # A CAMPAIGN NEEDS /results TO BE A MOUNT, NOT JUST A WRITABLE DIRECTORY. The
  # image creates /results owned by bench so a fresh volume is seeded writable,
  # which also means an unmounted /results passes the writability check below.
  # A campaign launched with --rm and no volume would then record into the
  # container's own filesystem and lose every paid run when it exited.
  if [ "$MODE" = "campaign" ] \
    && ! awk '$5 == "/results" { found = 1 } END { exit !found }' /proc/self/mountinfo; then
    die "/results is not a mounted volume, so every run would be paid for and discarded when the container exits. Mount one: -v <volume>:/results."
  fi
  if [ -d /results ] && [ -w /results ]; then
    log "Persisting results to the mounted volume"
    mkdir -p /results/runs
    python3 - <<'PY'
import json, pathlib
cfg = pathlib.Path("bench.config.json")
data = json.loads(cfg.read_text())
data["runs_root"] = "/results/runs"
cfg.write_text(json.dumps(data, indent=1) + "\n")
print("   runs_root -> /results/runs")
PY
    # ARTIFACTS ARE A SEPARATE PATH FROM runs_root, and setting only the latter
    # persisted nothing. runner.py writes workspaces under CFG["runs_root"] but
    # per-run artifacts -- transcript.jsonl, run.json, stderr.log, verify.txt --
    # under ARTIFACTS = ROOT/"runs", hardcoded to the THOL home. So /results/runs
    # stayed empty while every transcript died with the container, and the one
    # question the numbers could not answer -- what the extra turn through the
    # proxy actually IS -- needed exactly those transcripts.
    #
    # Symlinked rather than copied afterwards, so an interrupted campaign still
    # leaves behind everything it paid for.
    mkdir -p /results/artifacts
    rm -rf "$THOL_HOME/runs"
    ln -sfn /results/artifacts "$THOL_HOME/runs"
    echo "   per-run artifacts -> /results/artifacts"

    [ -e /results/results.sqlite ] || : > /results/results.sqlite
    ln -sf /results/results.sqlite "$THOL_HOME/results.sqlite"
    echo "   results.sqlite -> /results/results.sqlite"

    # runner.py caches cloned benchmark repos under ROOT/.cache/repos
    # (runner.py:32) and npm/uv/hf caches beside them. Without persisting this,
    # every segment re-clones django and cobra from scratch -- minutes of wall
    # time per segment, repeated, for bytes that never change (repos.lock.json
    # pins exact commits).
    mkdir -p /results/.cache
    rm -rf "$THOL_HOME/.cache"
    ln -sfn /results/.cache "$THOL_HOME/.cache"
    echo "   .cache -> /results/.cache (repo + npm caches persist across segments)"
  elif [ "$MODE" = "campaign" ]; then
    # FATAL FOR A CAMPAIGN, because the alternative is paying for runs and throwing
    # them away. This was a warning, and a mount that existed but was not writable
    # by `bench` took the same branch: four runs completed, nothing was recorded,
    # the leaderboard reported "no OK runs" and the next attempt re-ran them. A
    # campaign with nowhere to write its results has no reason to start.
    die "/results is not writable by $(whoami) (it is $(stat -c '%U:%G %a' /results 2>/dev/null || echo missing)). Every run would be paid for and discarded. Mount a volume the container can write, and do not nest another mount inside it."
  else
    echo "   WARNING: /results not writable -- run data will be lost when the container exits"
  fi

  # runner.py selftest builds scratch workspaces at runs_root/selftest/<task>
  # with shutil.copytree, which refuses a directory that already exists. Once
  # runs_root is persistent (above), the second segment dies with
  # FileExistsError before spending anything. These are throwaway workspaces,
  # not results, so clearing them is safe and required.
  rm -rf /results/runs/selftest 2>/dev/null || true

  log "Generating deterministic fixtures"
  # Seed of record is 42 for every campaign up to 2.1.183; THOL_FIXTURE_SEED
  # overrides it. Byte-identical across regenerations for a given seed.
  #
  # THOL's CONTRIBUTING.md documents only generate_fixtures.py, but that is
  # incomplete: the long- and mega-task generators produce ledger-debug,
  # code-debug, cascade-debug and pipeline-debug, and `runner.py selftest`
  # aborts with "fixture 'cascade-debug' missing" without them. All three must
  # run, in this order.
  #
  # GENERATE ONCE, THEN REUSE. Regeneration is not reliably reproducible in
  # practice: two runs of gen_megatasks.py in this image produced
  # "cascade-debug: shipped RED 30/44" and then "25/44" despite its fixed
  # random.Random(20260619) seed, so something outside the seed (dict/set
  # iteration order under hash randomisation is the usual culprit) reaches the
  # output. That is survivable within one segment, where every arm sees the
  # same files, but a SEGMENTED campaign would hand different segments
  # different fixtures and quietly make the arms incomparable. Persisting the
  # first generation removes the question entirely.
  #
  # PYTHONHASHSEED is pinned as well, so a fresh /results also regenerates the
  # same way rather than merely being self-consistent.
  export PYTHONHASHSEED=0
  # A COMPLETION MARKER, not the mere existence of the directories. Presence
  # cannot distinguish a finished fixture set from one abandoned mid-copy, and
  # the failure is silent: a missing fixture scores as a failed task rather than
  # as a broken cache. The marker is written last, so it exists only if
  # everything before it did.
  if [ -f /results/fixtures/.complete ]; then
    echo "   reusing the persisted fixture set (identical across segments)"
    rm -rf fixtures/out fixtures/truth
    ln -sfn /results/fixtures/out fixtures/out
    ln -sfn /results/fixtures/truth fixtures/truth
  else
    python3 fixtures/generate_fixtures.py
    python3 fixtures/gen_longtasks.py
    python3 fixtures/gen_megatasks.py
    if [ -d /results ] && [ -w /results ]; then
      # PUBLISH ATOMICALLY. Copying directly into the final path leaves a
      # half-written fixture set if the process dies mid-copy, and the next run
      # sees `out` and `truth` present, takes the reuse branch, and measures
      # against fixtures that are missing files -- silently, because a missing
      # fixture reads as a task that scores zero rather than as a broken cache.
      # `cp -r a b` when `b` already exists also nests as `b/a`, which is the
      # same failure wearing a different shape.
      #
      # So: stage under a temp name, then move into place only once complete.
      rm -rf /results/fixtures.tmp
      mkdir -p /results/fixtures.tmp
      cp -r fixtures/out /results/fixtures.tmp/out
      cp -r fixtures/truth /results/fixtures.tmp/truth
      # Written LAST, inside the staging dir, so it can only exist on a set that
      # copied completely.
      : > /results/fixtures.tmp/.complete
      rm -rf /results/fixtures
      mv /results/fixtures.tmp /results/fixtures
      echo "   fixture set persisted for later segments"
    fi
  fi
  # The rig's local tasks (local-tasks/). Writes only what is absent, so a
  # persisted set gains them without upstream's fixtures being regenerated.
  python3 /home/bench/local-tasks/gen_local_fixtures.py fixtures

  log "Verifier selftest (gate: must PASS before any spend)"
  python3 runner.py selftest || die "selftest failed -- do not spend money on a harness whose verifiers are broken"
}

# ONE PROXY PER DISTINCT PORT found across the registered manifests.
#
# Not one shared proxy: knowledge injection is read from the PROXY's own
# environment when it starts, because a block that changes mid-session cannot
# live in a cached prefix. So an arm with injection on and an arm with it off
# are two processes by construction, and collapsing them would silently make
# the two arms identical -- the same class of failure the capability
# assertions above exist to prevent.
#
# Started here rather than in the image so a campaign that uses no proxy arm
# pays nothing, and so the port comes from the manifests rather than being
# repeated in two places that can drift.
PROXY_PIDS=""

stop_proxies() {
  [ -n "$PROXY_PIDS" ] || return 0
  for pid in $PROXY_PIDS; do kill "$pid" 2>/dev/null || true; done
  PROXY_PIDS=""
}
trap stop_proxies EXIT

start_proxies() {
  local spec started=0 logdir pid started_spec=""
  # name|port|knowledge|project-root|shared-graph, one line per arm, deduped by port.
  if ! spec="$(node -e "
    const fs = require('fs');
    const dir = '/home/bench/manifests';
    const byPort = new Map();
    for (const name of fs.readdirSync(dir)) {
      let m;
      try { m = require(dir + '/' + name + '/manifest.json'); } catch { continue; }
      const env = (m.settings && m.settings.env) || {};
      if (!env.TOKEN_OPTIMIZER_PROXY) continue;
      const base = env.ANTHROPIC_BASE_URL || '';
      const port = base && new URL(base).port;
      if (!port) continue;
      // loadFindings reads <root>/.token-optimizer/wiki, so the root is the
      // wiki dir with that suffix removed. An arm that points its wiki dir
      // somewhere else gets no findings rather than a wrong root.
      const wiki = env.TOKEN_OPTIMIZER_WIKI_DIR || '';
      const suffix = '/.token-optimizer/wiki';
      const root = wiki.endsWith(suffix) ? wiki.slice(0, -suffix.length) : '';
      const knowledge = env.TOKEN_OPTIMIZER_PROXY_KNOWLEDGE ? '1' : '';
      // CARRIED FROM THE MANIFEST BECAUSE THE PROXY IS NOT THE AGENT. An arm's
      // settings.env configures the harness; this proxy is a separate process
      // started here, so anything it needs has to be read out and passed on
      // explicitly. Declaring the flag in the manifest and stopping there would
      // have left it inert -- the arm would look configured and the scope
      // filter would never fire, which is the exact silent-null shape this rig
      // has produced before.
      // PASSED THROUGH, NOT COERCED. A truthy ternary turned every non-empty value
      // into '1', so a manifest declaring "0" or "false" -- the spellings an
      // operator would reach for to say NOT shared -- arrived as an assertion
      // that the graph IS shared. The proxy would then drop every
      // project-scoped finding from a per-project graph, which is the exact
      // failure this flag exists to prevent, inverted. The separator is '|', so
      // only that character needs excluding.
      const shared = String(env.TOKEN_OPTIMIZER_GRAPH_SHARED ?? '').replace(/\|/g, '');
      // '|' as the separator, not a tab: this snippet is inside a
      // double-quoted shell string, and an escaped tab or newline here has
      // to survive both the shell and the file it was written into. One of
      // them already arrived as a real newline and made this a syntax
      // error. A character that needs no escape cannot.
      if (!byPort.has(port)) byPort.set(port, [name, port, knowledge, root, shared].join('|'));
    }
    for (const row of byPort.values()) console.log(row);
  ")"; then
    die "could not read the manifests to find which arms declare a proxy. An empty answer here is indistinguishable from 'no arm wants one', which would start nothing and leave every proxy arm pointing at a dead port."
  fi
  # Genuinely no proxy arm in this campaign, which costs nothing.
  [ -n "$spec" ] || return 0

  log "Starting the compression proxy for the arms that declare one"
  while IFS='|' read -r name port knowledge root shared; do
    [ -n "$port" ] || continue
    # A knowledge arm whose graph directory cannot be created would inject
    # nothing and measure exactly the plain proxy arm, so this is fatal
    # rather than best-effort.
    if [ -n "$root" ]; then
      mkdir -p "$root/.token-optimizer/wiki" \
        || die "arm $name needs a graph directory at $root/.token-optimizer/wiki and it could not be created. That arm would inject nothing and silently measure the plain proxy arm."
    fi
    # /results is a mount and may be absent or read-only; a redirect that fails
    # would leave the proxy unstarted with no log saying why.
    logdir=/results
    [ -d /results ] && [ -w /results ] || logdir=/tmp
    # THE LEDGER, so a cost difference can be attributed instead of argued about.
    # The screen measured 36 turns against 35 and $0.58 against $0.43: turns barely
    # moved and money did, so the difference is per-turn token spend -- but nothing
    # recorded WHICH KIND of token, and a cache read bills at 0.1x against a write
    # at 1.25x. This writes the usage the provider reports beside what compression
    # did to the same request. It lands in $logdir, which is the results volume
    # when one is mounted, so it survives a --rm container.
    TOKEN_OPTIMIZER_PROXY=1     TOKEN_OPTIMIZER_PROXY_KNOWLEDGE="$knowledge"       TOKEN_OPTIMIZER_PROXY_ACCOUNTING="$logdir/ledger-$port.jsonl"       TOKEN_OPTIMIZER_PROXY_NULL="${TOKEN_OPTIMIZER_PROXY_NULL:-}"       TOKEN_OPTIMIZER_PROXY_DEFER_TOOLS="${TOKEN_OPTIMIZER_PROXY_DEFER_TOOLS:-}"       TOKEN_OPTIMIZER_PROXY_KEEP_TOOLS="${TOKEN_OPTIMIZER_PROXY_KEEP_TOOLS:-}"       TOKEN_OPTIMIZER_PROXY_DROP_THINKING="${TOKEN_OPTIMIZER_PROXY_DROP_THINKING:-}"       TOKEN_OPTIMIZER_PROXY_KNOWLEDGE_CHARS="${TOKEN_OPTIMIZER_PROXY_KNOWLEDGE_CHARS:-}"       TOKEN_OPTIMIZER_GRAPH_SHARED="${shared:-${TOKEN_OPTIMIZER_GRAPH_SHARED:-}}"       node "$PKG/dist/proxy/cli.js" --port "$port"         ${root:+--project-root "$root"}         >>"$logdir/proxy-$port.log" 2>&1 &
    pid=$!
    PROXY_PIDS="$PROXY_PIDS $pid"
    # Remembered per port, because "something answers on this port" is NOT the
    # same claim as "our proxy is up" -- see the liveness check below.
    started_spec="$started_spec$name|$port|$pid
"
    started=$((started + 1))
    echo "   $name on 127.0.0.1:$port${knowledge:+ (knowledge on, root $root)}"
  done <<EOF
$spec
EOF

  # PROVE IT IS OURS AND LISTENING before spending money. A proxy that failed
  # to bind leaves every request in its arm hitting a closed port, and the
  # campaign then reads as "compression destroys task outcome" rather than
  # "there was no proxy".
  #
  # BOTH HALVES ARE NEEDED. A connect test alone passes against ANY process
  # holding the port -- a squatter, or a stale proxy left over from an earlier
  # run with different settings, which is the "two arms are silently identical"
  # failure the capability assertions above exist to prevent. Verified by
  # squatting on 8787 and watching the connect-only check pass. So the process
  # we started must also still be alive: a bind failure kills it, and that is
  # what tells the two cases apart.
  sleep 2
  while IFS='|' read -r name port pid; do
    [ -n "$pid" ] || continue
    kill -0 "$pid" 2>/dev/null \
      || die "the proxy for arm $name exited instead of listening on 127.0.0.1:$port. Most likely the port was already taken. See proxy-$port.log under /results, or under /tmp when /results is not writable."
    node -e "
      const net = require('net');
      const s = net.connect($port, '127.0.0.1');
      s.on('connect', () => { s.end(); process.exit(0); });
      s.on('error', () => process.exit(1));
    " || die "the proxy for arm $name is running but nothing accepts on 127.0.0.1:$port -- see proxy-$port.log"
  done <<EOF
$started_spec
EOF
  echo "   $started proxy process(es) listening"
}

case "$MODE" in
  selftest)
    prepare
    log "Rig is ready. Competitors available:"
    cd "$THOL_HOME" && python3 runner.py list
    ;;

  calibrate)
    # Measure the control's own variance before comparing anything to it.
    # THOL's protocol step 1: no competitor delta smaller than the control
    # noise floor may be presented as a real effect.
    prepare
    cd "$THOL_HOME"
    log "Calibrating control noise floor"
    python3 runner.py stabilize -c control -t all "$@"
    ;;

  campaign)
    prepare
    cd "$THOL_HOME"
    : "${THOL_CAMPAIGN:?set THOL_CAMPAIGN to the Claude Code version label}"

    # THE TREE IS RECORDED BESIDE THE CAMPAIGN, NOT INSIDE IT.
    #
    # An earlier version appended `tree:<hash>` to THOL_CAMPAIGN so provenance
    # would ride along on every run row. That breaks EVERY run: runner.py gates
    # on `cver.startswith(want)`, so a THOL_CAMPAIGN longer than the detected
    # client version exits with "campaign pin mismatch" before any work happens.
    # Verified: "2.1.251 (Claude Code)" does not start with
    # "2.1.251 (Claude Code) tree:713161d04c37".
    #
    # The selftest gate did not catch it, because that check runs on the
    # campaign path only -- which is exactly why a review caught it instead.
    #
    # So THOL_CAMPAIGN stays exactly the client version, and the tree is written
    # beside the results, keyed by campaign, where a reader joins the two.
    if [ -f /opt/optimizer-provenance.json ] && [ -d /results ] && [ -w /results ]; then
      node -e "
        const fs = require('fs');
        const p = require('/opt/optimizer-provenance.json');
        const slug = String(process.env.THOL_CAMPAIGN).replace(/[^A-Za-z0-9.-]+/g, '_');
        const out = '/results/provenance-' + slug + '.json';
        if (fs.existsSync(out)) {
          const prior = JSON.parse(fs.readFileSync(out, 'utf8'));
          if (prior.tree !== p.tree)
            throw new Error('Cannot resume on a different tree. Use a fresh results volume.');
        }
        fs.writeFileSync(out, JSON.stringify({ campaign: process.env.THOL_CAMPAIGN, ...p }, null, 2) + '\n');
        console.log('   provenance -> ' + out);
      "
    fi
    start_proxies
    log "Campaign: $THOL_CAMPAIGN"
    : "${THOL_ARM_ORDER_FILE:?campaign requires a precommitted arm order plan}"
    if [ -d /results ] && [ -w /results ]; then
      order_hash="$(sha256sum "$THOL_ARM_ORDER_FILE" | cut -d ' ' -f 1)"
      campaign_hash="$(printf '%s' "$THOL_CAMPAIGN" | sha256sum | cut -d ' ' -f 1)"
      order_pin="/results/arm-order-campaign-$campaign_hash.json"
      if [ -f "$order_pin" ] && ! cmp -s "$THOL_ARM_ORDER_FILE" "$order_pin"; then
        die "Arm order changed for this campaign; use a separate results volume"
      fi
      cp "$THOL_ARM_ORDER_FILE" "$order_pin"
      cp "$THOL_ARM_ORDER_FILE" "/results/arm-order-$order_hash.json"
    fi
    python3 /home/bench/scripts/ordered_campaign.py runner.py run "$@"
    log "Building leaderboard"
    python3 leaderboard.py || true
    if [ -d /results ] && [ -w /results ]; then
      mkdir -p /results/leaderboard
      cp -f docs/data/results.json /results/leaderboard/ 2>/dev/null || true
      echo "   leaderboard JSON copied to /results/leaderboard/"
    fi
    ;;

  report)
    cd "$THOL_HOME"
    python3 leaderboard.py
    ;;

  shell)
    exec /bin/bash
    ;;

  *)
    die "Unknown mode '$MODE'. Use: selftest | calibrate | campaign | report | shell"
    ;;
esac
