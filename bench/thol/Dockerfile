# THOL benchmark rig for token-optimizer-mcp.
#
# THOL assumes a Linux host: /tmp sandboxes, `sh -c` installers, and a
# sanitized PATH. This image reproduces that faithfully so the numbers we get
# are comparable in shape to a submittable campaign.
#
# THE COMPETITOR TOOLCHAIN IS INSTALLED, and the reason it was skipped no longer
# holds. The original note said the Rust/uv toolchain existed "for codegraph,
# rtk, squeez, graphify, altA and code-review-graph -- none of which we are
# measuring". That was the whole problem: not measuring them meant a week of
# work produced a benchmark we controlled and no idea where we stood against
# anyone. THOL registers 46 competitors, 12 of them verified with pinned
# versions, and every one installs without an account -- including tokenade,
# which was wrongly reported here as blocked on an activation key.
#
# Everything is version-pinned by THOL's own setup script: npm packages at exact
# versions, cargo from a git tag, uv tools at exact versions, and one release
# binary verified by sha256. So the board is reproducible rather than "whatever
# was latest the day we built".

FROM node:22-bookworm

ARG CLAUDE_VERSION=2.1.325
# The runtime label the working-tree tarball is seeded under. An arm that pins
# TOKEN_OPTIMIZER_VERSION must name THIS value, or launch.mjs installs that
# version from npm and the arm silently measures a different build. The
# token-optimizer-mcp arm kept pinning 7.1.0 from 2026-09-18 while releases moved
# to 7.10.0, so any run would have measured 7.1.0. entrypoint.sh refuses a
# mismatch. 7.11.0 is the release this rig
# was brought up to date for (2026-11-14), alongside Claude Code 2.1.325.
ARG OPTIMIZER_VERSION=7.11.0

ENV DEBIAN_FRONTEND=noninteractive

RUN apt-get update && apt-get install -y --no-install-recommends \
      python3 python3-venv python3-pip python3-pytest python-is-python3 \
      git curl ca-certificates \
      jq sqlite3 ripgrep less procps \
    && rm -rf /var/lib/apt/lists/*

# THE BENCHMARK WAS MEASURING ITS OWN ENVIRONMENT. Captured with
# --output-format stream-json on the debug task, three of six tool calls were
# the agent fighting this image rather than doing the work:
#
#   python -m pytest        -> `python` did not exist, only python3
#   python3 -m pytest       -> pytest was not installed
#   pip install pytest; ... -> no network, so it hand-rolled a test runner
#
# The task prompt says to run `python -m pytest -q`, so every debug measurement
# taken before this line was substantially friction, not agent behaviour: the
# ~10 median turns, the 1.9x spread, and the "discretionary exploration"
# diagnosis all inherited it. python-is-python3 and python3-pytest make the
# stated command work, so what remains to measure is the agent.
RUN python3 -m pytest --version && python --version

# Claude Code is the harness under test. Pin it: leaderboard.py warns on mixed
# versions, and a campaign is only valid on a single client version.
RUN npm install -g @anthropic-ai/claude-code@${CLAUDE_VERSION}

# Created before the runtime seeding below so that chown can name the user
# rather than guess a uid. Claude Code refuses --dangerously-skip-permissions
# as root, and every THOL run passes that flag.
RUN useradd -ms /bin/bash bench

# THE WORKING TREE, NOT THE REGISTRY.
#
# `npm run bench:build` packs this repo into thol/pkg/optimizer.tgz first, so the
# harness grades the code beside it. Installing from the registry instead meant
# the image could not measure anything unreleased -- and worse, could do so
# SILENTLY: an arm pinning a mode the published build does not recognise falls
# back to the default, so two arms become identical and the campaign produces a
# meaningless comparison rather than an error.
#
# To measure a published release, check out its tag and build from there.

# The competitors, pinned, installed from the registry because that is how a
# user gets them.
#
# PRESENT IN EVERY IMAGE, INCLUDING THE ONE CONTROL RUNS ON, and that is
# deliberate: an arm is a settings file, so if a competitor were installed only
# for its own arm the image digest would differ between arms and the ledger
# would -- correctly -- refuse to compare them. Installed and unconfigured, they
# do nothing: control names no hooks, so nothing of theirs is ever invoked.
#
# Pinned rather than floating, for the same reason the optimizer tarball is
# built from this tree: `npm i -g name@latest` inside a rebuild would silently
# change what a competitor arm measured while the arm definition, the settings
# and the results file all still said the same thing.
#
# claude-token-optimizer's twelve hooks are shell scripts that live in the
# PROJECT (see bench/ledger/competitors/), but nine of them shell out to `cto`,
# so the package has to be here as well as the scaffold.
# Latest published as of 2026-11-11 (claude-token-optimizer 2.3.20 is still
# current; tokenjuice moved from 0.8.1). Keep in step with competitor-pins.json.
RUN npm install -g claude-token-optimizer@2.3.20 tokenjuice@0.11.3

# Pre-seed a SHARED managed runtime for plugin/launch.mjs.
#
# Why this is required, and not an optimisation. launch.mjs does not serve the
# globally-installed copy: on a cold runtime it logs "no cached server;
# installing latest" and npm-installs @latest into its own versions dir. Two
# consequences for a benchmark, both fatal:
#   1. version_pin becomes a fiction -- an image pinned to 6.0.1 measured 6.0.2;
#   2. THOL gives every run a throwaway HOME, so the default runtime location
#      (~/.token-optimizer/runtime) is empty on all 153 runs -- meaning 153
#      cold npm installs, ~18s each, and a tool that can change under the
#      campaign if anything is published mid-run.
#
# Seeding the layout launch.mjs expects (versions/<v>/node_modules/<pkg>, plus
# a `current` marker) and pointing TOKEN_OPTIMIZER_RUNTIME at it outside the
# sandbox HOME fixes all three, while still exercising the real shipped launch
# path rather than bypassing it.
#
# .last-refresh must be seeded too: refreshDueNow() returns TRUE when the
# marker is unreadable (plugin/launch.mjs, the `catch` falls through to
# `return true`), so a large REFRESH_INTERVAL_MS alone does not pin anything.
ENV TOKEN_OPTIMIZER_RUNTIME=/opt/token-optimizer-runtime

USER bench
WORKDIR /home/bench

# PINNED, because the harness is half of every measurement.
#
# Cloning the default branch meant a rebuild could pick up THOL task, fixture or
# scoring changes, so the same optimizer build would score differently on two
# days with nothing in this repo having changed -- which destroys the only thing
# a benchmark is for. Ratios are compared across campaigns; that comparison is
# meaningless if the ruler moves.
#
# Bumping this is a deliberate act that starts a NEW campaign: results either
# side of a bump are not comparable, and mixing them is the mistake the pin
# exists to prevent. Record the bump alongside the results it produced.
ARG THOL_REV=5ee6ea7f81dc21db1aae8d359cda3e1f7ded6dde
RUN git clone https://github.com/pi-infected/token-harness-optimizer-leaderboard.git thol \
    && git -C thol checkout --quiet ${THOL_REV} \
    && test "$(git -C thol rev-parse HEAD)" = "${THOL_REV}"

# THE COMPETITORS AT THEIR LATEST VERSIONS, not THOL's. Upstream THOL pins each
# competitor at the version it last ran (June-July 2026) and has no newer
# commit, so measuring against THOL_REV alone means measuring stale products.
# competitor-pins.json records the current version of every runnable
# competitor; apply-competitor-pins.py rewrites THOL's install script and
# manifests to it, and fails the build if any pin did not land exactly where
# expected. Like THOL_REV, changing a pin starts a new campaign.
COPY --chown=bench:bench thol/competitor-pins.json thol/apply-competitor-pins.py /home/bench/pins/
RUN python3 /home/bench/pins/apply-competitor-pins.py /home/bench/thol

# THOL ships no requirements.txt: fixtures/generate_fixtures.py, tasks/_vlib.py
# and every verify.py import stdlib only. So there is nothing to pip install,
# and no venv is needed to work around Debian's PEP 668 protection.
ENV THOL_HOME=/home/bench/thol
# The competitor field, installed from THOL's own pinned setup script.
#
# RUN AS ROOT then handed back to `bench`: cargo and uv drop binaries into
# root-owned prefixes, and the runner needs them on PATH for every sandbox.
#
# `|| true` on the script as a whole would hide a competitor failing to install,
# which is how a benchmark ends up silently missing an arm -- so it is NOT used.
# A competitor that cannot be installed should fail the build loudly, and the
# board should say who is absent and why.
# A SHARED PREFIX, NOT ROOT'S HOME, and this was not a style preference.
#
# The previous form installed into /root/.cargo and /root/.local and then tried
# to expose them with `find -type f -executable ... -exec ln -sf`. Measured in
# the built image, running as `bench`, that left EVERY competitor unreachable:
#
#   rtk squeez uv uvx cargo rustc   ->  all "NOT ON PATH"
#   ls /root/.cargo/bin             ->  permission denied
#
# Two independent faults. `-type f` skips rustup's shims, which are symlinks
# (`cargo -> rustup`), so cargo and rustc were never linked at all. And the
# links that WERE made pointed inside /root, which 0700 keeps `bench` out of --
# so even `rtk` and `uv`, which did get symlinked, dangle for the user that
# actually runs the benchmark.
#
# The consequence is not cosmetic: the whole reason this toolchain exists is to
# measure the cargo/uv competitors -- rtk, squeez, graphifyy, code-review-graph
# and alternative-a -- and not one of them could be executed by the runner.
#
# CARGO_HOME/RUSTUP_HOME/UV_TOOL_BIN_DIR put everything under /usr/local, which
# is already on every user's PATH and world-readable, so no symlink pass is
# needed and there is nothing left to dangle. UV_PYTHON_INSTALL_DIR likewise: a
# tool needing a newer Python than the system's (headroom 0.45, graphify 0.9.125)
# gets a uv-managed interpreter, which otherwise lands in /root/.local/share/uv
# and leaves that tool's venv unusable for the bench user.
# CARGO_BUILD_JOBS IS A MEMORY BOUND, not a speed preference. Cargo defaults to
# one job per core and each rustc holds its own working set, so on a 4-core VM
# the competitor crates peaked hard enough to get the docker daemon OOM-killed
# mid-build -- twice. Two jobs builds slower and finishes, which is strictly
# better than fast and dead.
ENV CARGO_HOME=/usr/local/cargo \
    RUSTUP_HOME=/usr/local/rustup \
    CARGO_BUILD_JOBS=2 \
    UV_TOOL_BIN_DIR=/usr/local/bin \
    UV_TOOL_DIR=/usr/local/uv-tools \
    UV_INSTALL_DIR=/usr/local/bin \
    UV_PYTHON_INSTALL_DIR=/usr/local/uv-python
USER root
# python3-dev IS REQUIRED, and pipefail is what revealed it. `alternative-a[all]`
# depends on hnswlib, which builds a C++ extension and needs Python.h:
#
#   fatal error: Python.h: No such file or directory
#   hint: `hnswlib` (v0.8.0) was included because `alternative-a[all]` (v0.27.0)
#
# That failure has been happening on every build and was invisible, because the
# installer's output went through `tail` and the RUN reported tail's status. So
# altA -- a registered THOL competitor, and one we specifically want to
# measure against -- was silently absent from the board.
# PINNED, for the same reason THOL_REV is pinned: a benchmark whose ruler moves
# cannot compare two campaigns. `stable` and an unversioned installer script are
# moving targets, so the same THOL revision could be measured against different
# compilers on two different days with nothing in this repo having changed.
#
# These are the versions the image ACTUALLY resolved and that the competitor
# crates are known to build against, read out of the built image rather than
# guessed: build-essential 12.9, python3-dev 3.11.2-1+b1, rustc/cargo 1.98.1,
# uv 0.12.10. Bumping any of them starts a new campaign, exactly as bumping
# THOL_REV does, and the bump should be recorded with the results it produced.
ARG RUST_VERSION=1.98.1
ARG UV_VERSION=0.12.10
RUN apt-get update \
    && apt-get install -y --no-install-recommends \
         build-essential=12.9 \
         python3-dev=3.11.2-1+b1 \
    && rm -rf /var/lib/apt/lists/* \
    && curl -fsSL https://sh.rustup.rs \
       | sh -s -- -y --profile minimal --default-toolchain "${RUST_VERSION}" --no-modify-path \
    && curl -fsSL "https://astral.sh/uv/${UV_VERSION}/install.sh" | sh
ENV PATH="/usr/local/cargo/bin:${PATH}"

# PIPEFAIL, because the shell form reports the LAST command's status. `bash
# setup/install_competitors.sh 2>&1 | tail -40` returns tail's exit code, so a
# competitor failing to install left the build green and the board quietly
# short an arm -- the exact outcome the comment above says must not happen.
# This repository has already been bitten once by `$?` after a pipe.
# `$HOME/.local/bin` MUST EXIST FIRST. Not every step of the installer honours
# the uv variables above: the edgee step ends in
#
#   install -m755 "$EDGEE_TMP/edgee" "$HOME/.local/bin/edgee"
#
# which writes to that path directly. It used to exist only as a side effect of
# the uv installer defaulting there; pointing UV_INSTALL_DIR at /usr/local/bin
# removed that side effect and edgee started failing -- a regression introduced
# by this very change, and visible only because pipefail now reports it.
RUN mkdir -p "$HOME/.local/bin"

# The EXEC form with an explicit bash, because RUN's shell form is `/bin/sh -c`
# and Debian's sh is dash, which has no `pipefail` -- `set -o pipefail` there
# exits 2 and fails the build for the wrong reason.
# RETRIED THREE TIMES, AND STILL FAILS LOUDLY. Now that pipefail actually
# propagates the installer's status, a single transient upstream hiccup costs the
# whole build: observed once as
#
#   >> edgee v0.2.13 (pinned release binary, sha256-verified)
#   curl: (22) The requested URL returned error: 500
#
# from GitHub's release CDN, where the same URL returned 200 on the next attempt.
# That is worth retrying and NOT worth hiding -- the previous `| tail` swallow
# turned exactly this into a silently missing competitor. A bounded retry keeps
# the guarantee that a real failure stops the build while not making a ten-minute
# image hostage to one bad response. The installer's steps are re-runnable: npm,
# cargo and uv installs are idempotent and the edgee step re-downloads.
RUN ["/bin/bash", "-o", "pipefail", "-c", \
     "cd \"$THOL_HOME\"; for attempt in 1 2 3; do \
        if bash setup/install_competitors.sh 2>&1 | tail -40; then exit 0; fi; \
        echo \"install_competitors.sh failed (attempt $attempt of 3)\"; \
        sleep $((attempt * 10)); \
      done; \
      echo 'FATAL: competitor install failed three times'; exit 1"]

# COPIED, NOT SYMLINKED, for anything the installer still puts in root's home.
# A symlink into /root dangles for `bench` -- that is half of why the previous
# arrangement left every competitor unreachable -- so the files themselves are
# moved somewhere world-readable.
RUN if [ -d "$HOME/.local/bin" ]; then \
      cp -a "$HOME/.local/bin/." /usr/local/bin/ && chmod -R a+rX /usr/local/bin; \
    fi

# THE TOOLCHAIN IS VERIFIED AS THE USER THAT WILL RUN IT, not as root, because
# root could reach the old location perfectly well and that is precisely why the
# breakage survived a build. A competitor the runner cannot execute is a missing
# arm, and a missing arm must fail the build rather than the campaign.
RUN chmod -R a+rX /usr/local/cargo /usr/local/rustup /usr/local/uv-tools 2>/dev/null || true

# LINKED INTO /usr/local/bin SO A LOGIN SHELL CANNOT LOSE THEM. The image's
# ENV PATH carries /usr/local/cargo/bin, but `bash -l` sources /etc/profile and
# replaces PATH with /usr/local/bin:/usr/bin:/bin:/usr/local/games:/usr/games --
# measured, not assumed. Under that PATH uv, edgee and altA survive because
# they live in /usr/local/bin, while cargo, rustc, rtk and squeez disappear.
# Whether THOL's runner ever uses a login shell is not something this image
# should depend on, so the cargo-built competitors are reachable either way.
# Symlinks are safe here, unlike the /root arrangement they replace: the target
# is world-readable, and the rustup shims resolve through CARGO_HOME/RUSTUP_HOME
# which are ENV and survive a PATH reset.
RUN set -eu; \
    for f in /usr/local/cargo/bin/*; do \
      [ -e "$f" ] || continue; \
      ln -sf "$f" "/usr/local/bin/$(basename "$f")"; \
    done

# Tokenade as a product (#565), not THOL's rules-text replica: the arm's
# setup_commands run its own `tokenade install --only claude-code --yes`, whose
# hooks call this binary. No account is needed. TOKENADE_ALLOW_ROOT is only for
# this root-owned global install; TOKENADE_NO_AUTO_UPDATE stops the CLI moving
# off the pin mid-campaign (the arm sets it again for the sandbox user). It sits
# here, below the toolchain layers, so a tokenade bump does not rebuild cargo and
# uv underneath it.
RUN TOKENADE_ALLOW_ROOT=1 TOKENADE_NO_AUTO_UPDATE=1 npm install -g @tokenade/cli@2.0.14 \
 && tokenade --version | grep -qx 'tokenade 2.0.14'

USER bench
# ASSERTED UNDER A LOGIN SHELL, deliberately the harsher case. An earlier version
# of this check ran in the build's default shell, passed, and a probe with
# `bash -lc` then found cargo, rustc, rtk and squeez missing -- the assertion had
# been testing the easy path.
RUN bash -lc 'set -eu; \
    for t in cargo rustc uv uvx rtk squeez edgee headroom tokenade tokenjuice cto; do \
      command -v "$t" >/dev/null 2>&1 || { echo "FATAL: $t not on PATH for $(id -un) under a login shell"; exit 1; }; \
    done; \
    echo "competitor toolchain reachable as $(id -un), login shell included"'


# THE OPTIMIZER GOES LAST, and that is a caching decision rather than a
# logical one. `npm run bench:build` repacks optimizer.tgz on every code change,
# and Docker invalidates every layer after a changed COPY -- so while these
# steps sat near the top, editing one TypeScript file rebuilt cargo, rustup and
# uv underneath them. That cost about eight minutes and enough memory that three
# consecutive rebuilds were killed by the host. Nothing above depends on the
# optimizer, so putting it here leaves the expensive toolchain layers cached and
# a code change rebuilds only what actually changed.
USER root
COPY thol/pkg/optimizer.tgz /tmp/optimizer.tgz
# The tree that produced the tarball, so a result is attributable to exact
# content rather than to a version string that cannot tell two branches apart.
COPY thol/pkg/provenance.json /opt/optimizer-provenance.json
RUN npm install -g /tmp/optimizer.tgz

RUN mkdir -p ${TOKEN_OPTIMIZER_RUNTIME}/versions/${OPTIMIZER_VERSION} \
    && cd ${TOKEN_OPTIMIZER_RUNTIME}/versions/${OPTIMIZER_VERSION} \
    && npm install --prefix . --no-audit --no-fund /tmp/optimizer.tgz \
    && printf '%s' "${OPTIMIZER_VERSION}" > ${TOKEN_OPTIMIZER_RUNTIME}/current \
    && node -e "require('fs').writeFileSync(process.env.TOKEN_OPTIMIZER_RUNTIME + '/.last-refresh', String(Date.now()))" \
    && chown -R bench:bench ${TOKEN_OPTIMIZER_RUNTIME}

# THE RESULTS MOUNT POINT EXISTS IN THE IMAGE, OWNED BY THE USER THAT WRITES IT.
# Docker seeds an empty named volume from the image's directory at the mount
# path, ownership included -- but only if that directory exists. Without it, a
# fresh volume came up root:root 755, and the entrypoint (rightly) refused to run
# a campaign whose results it could not keep. Only volumes first initialised by
# some earlier image happened to be writable.
RUN mkdir -p /results && chown bench:bench /results

USER bench

# Pin the optimizer's warm-launch shim to the installed copy. launch.mjs
# background-refreshes to @latest every 6h by default, which would let the
# measured version drift mid-campaign; a very large interval makes it serve the
# pinned build until the runtime dir is cleared. This keeps the faithful launch
# path (what real users run) while satisfying THOL's version_pin requirement.
ENV TOKEN_OPTIMIZER_REFRESH_INTERVAL_MS=999999999999

# Paths are relative to the build context, which is `bench/` -- so builds run as
# `docker build -f bench/thol/Dockerfile bench/`. The rig this came from used
# `bench/` as both context and script root; here the scripts live one level
# deeper, under thol/.
COPY --chown=bench:bench thol/entrypoint.sh /home/bench/scripts/entrypoint.sh
COPY --chown=bench:bench thol/ordered_campaign.py /home/bench/scripts/ordered_campaign.py
COPY --chown=bench:bench thol/manifests/ /home/bench/manifests/
# THE RIG'S LOCAL TASKS (local-tasks/README.md): not part of upstream THOL,
# whose task set is frozen per campaign and changes only by PR there. They are
# copied in beside THOL's own so runner.py treats them alike, and their
# fixtures are generated by the entrypoint after upstream's.
COPY --chown=bench:bench thol/local-tasks/ /home/bench/local-tasks/
RUN cp -r /home/bench/local-tasks/tasks/. /home/bench/thol/tasks/

ENTRYPOINT ["/bin/bash", "/home/bench/scripts/entrypoint.sh"]
CMD ["selftest"]
