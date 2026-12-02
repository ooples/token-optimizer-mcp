# The paid campaign's agent image: the qualification image (every field product
# at its admitted version, Codex CLI 0.169.0) plus the two first-party arms, with
# the THOL rig removed from the agent's view. Task truth lives only in the
# fixture volume, which is never mounted here; the rig's generators and verifiers
# are deleted so no agent can regenerate or read a grader.
#
# Each first-party arm also gets its own seeded launcher runtime
# (versions/<v>/node_modules/<pkg>, `current`, `.last-refresh`), the layout
# plugin/launch.mjs serves from. Without it the MCP launcher npm-installs the
# version from the registry at launch: a network-denied turn stalls, and a paid
# turn would measure the published package instead of the packed arm.
# arm_setup.py points TOKEN_OPTIMIZER_RUNTIME at it and pins
# TOKEN_OPTIMIZER_VERSION, which disables the background refresh.
#
# Build context: a directory holding candidate.tgz, candidate.json, master.tgz and
# master.json (bench/thol/pkg output of src/scripts/bench-pack.mjs, renamed).
ARG BASE=thol-qualification:v17
FROM ${BASE}
USER root
COPY candidate.tgz master.tgz /tmp/arms/
COPY candidate.json /opt/arms/candidate/provenance.json
COPY master.json /opt/arms/master/provenance.json
RUN npm install --prefix /opt/arms/candidate --no-audit --no-fund /tmp/arms/candidate.tgz \
 && npm install --prefix /opt/arms/master --no-audit --no-fund /tmp/arms/master.tgz \
 && for arm in candidate master; do       v=$(node -p "require('/opt/arms/'+process.argv[1]+'/node_modules/@ooples/token-optimizer-mcp/package.json').version" $arm)       && r=/opt/arms/$arm/runtime && mkdir -p $r/versions/$v       && npm install --prefix $r/versions/$v --no-audit --no-fund /tmp/arms/$arm.tgz       && printf '%s' "$v" > $r/current       && node -e "require('fs').writeFileSync(process.argv[1], String(Date.now()))" $r/.last-refresh       && chown -R bench:bench $r || exit 1;     done  && rm -rf /tmp/arms \
 && rm -rf /home/bench/thol /home/bench/local-tasks /home/bench/manifests /results \
 && test ! -e /home/bench/thol/tasks && codex --version
USER bench
WORKDIR /home/bench
ENTRYPOINT ["python3"]
