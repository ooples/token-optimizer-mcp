# Free qualification and evidence repair

**The one authorized paid campaign is `paid_campaign.py`, pre-registered in
[PAID-PREREGISTRATION.md](PAID-PREREGISTRATION.md) with a $100 cap.** Everything
else here is free qualification: no provider credentials or host HOME are
mounted into qualification containers. Activation runs use Docker `--network none`; package/source
preparation is separate, with npm/Bun lifecycle scripts disabled and uv source
builds disabled. Rust dependency fetches happen before network-denied builds.

The [full 47-product status](results-v1/STATUS.md), [JSON](results-v1/qualification-matrix.json)
and [CSV](results-v1/qualification-matrix.csv) distinguish source verification,
installation, mock-provider client wiring, native hooks and MCP known answers.
They do not rank savings. Research, standalone transformations, IDE extensions,
Claude and OpenCode integrations remain visible in separately reviewed cohorts.
An upstream badge is not an exclusion rule.

The [completed paid results](../campaigns/610-codex-board/results-v1/RESULTS.md)
remain unchanged: both versions passed 85/85 tasks; the candidate's task-median
geometric cost ratio was **1.020455**, failing its <=1.00 gate. That campaign has
no competitor arm and no true no-optimizer control. All [170 rows](../campaigns/610-codex-board/review/all-170-runs.csv)
and [458 historical records](../campaigns/610-codex-board/review/historical-all-runs.csv)
are available separately. Historical Claude results cannot be pooled with Codex.

## Verified controls and their limits

- `guarded_report.py` requires independent evidence admission before invoking
  the unchanged historical analysis. It checks identities, hashes, raw usage,
  hook execution, live model receipts, classifications, selected settings and
  score bounds. Unreadable input replaces a stale verdict with a rejection.
  The explicit historical publication normalization drops `startedAt` and adds
  null `selectedSettings` only when absent; it does not allow arbitrary omissions.
- `lifecycle.py` journals dispatch before execution and counts setup, failed and
  successful attempts. Unknown usage, infrastructure errors, interruption,
  reservation overrun and insufficient remaining budget stop further dispatch.
  **This is a library, not the replacement paid runner.** Provider-side hard
  limits, process/container supervision, watchdog behavior and actual update
  delivery still need integration and rehearsal. A local status file is not a
  delivered chat notification; a reservation is not a provider-enforced cap.
- `workspace_evidence.py` retains final workspace bytes with per-file and archive
  hashes, preserving internal relative symlinks and rejecting escaping chains.
  `full_suite_isolation.py` prepares the actual 17 fixtures in isolated Docker
  volumes, mounts only their workspace subdirectory into a clean Python agent,
  and grades retained archives in separate containers. All 17 regraded identically
  twice. A separate oracle-derived QA control scored 1 for known-correct content
  and 0 for an empty answer. These are synthetic-agent pipeline checks, not
  model-quality results; production client images and further grader controls
  still require qualification. [Evidence](results-v1/full-suite-isolation.json).
- `docker_stage.py` supplies heartbeat/status updates, an operator STOP marker,
  owned-container cleanup and deadline handling for the network-denied rehearsal.
  Its tests check UTF-8/CRLF input bytes, timeout cleanup and default-network
  rejection. A paid provider transport, external watchdog and exposure limits are
  deliberately not enabled by this controller.
- `mock_codex.py` runs the actual pinned Codex CLI against a loopback Responses
  fixture. It requires an executed known-answer tool, completed turn, unchanged
  requested model/effort and multiple local protocol exchanges. Fake usage is
  explicitly synthetic and never included in cost results. Hook instrumentation
  preserves the vendor command and records original/instrumented manifest hashes.
- MCP probes reject an unknown tool and then require a known answer on the same
  connection. This establishes limited local recovery, not full task quality.
- `headroom_probe.py` tests the documented wrapper against a fake CLI and a local
  upstream. Its noisy-output fixture must retain the full failure line in the
  matching tool result, not merely elsewhere in the user prompt. Persistent
  proxy/config state after wrapping is recorded; the disposable container owns
  teardown. No head-to-head model result is inferred from byte reduction.

The new checks have adversarial negative controls for missing evidence, score 99,
wrong models, duplicated rows, stale reports, omitted fields, unknown cost,
interrupted attempts, false tool completion, dropped errors and changed routing.
See [the follow-up review](REVIEW.md) for remaining admission gaps.

## Paid campaign runner

`paid_campaign.py` integrates the pieces above into the replacement runner.
`plan` freezes the arms, the 19 tasks, the budget (`--budget-usd`), a seeded block order and the fingerprints
of both images, the native artifacts and every script it mounts. `run` refuses
changed inputs. Each attempt is supervised Docker stages under the lifecycle
ledger: workspace preparation and two independent gradings in the grader image,
arm setup (network-denied, `agent/arm_setup.py` with the admission recipes in
`arms.py`) and the agent turn (`agent/agent_turn.py`) in an agent image without
the THOL rig. Only the paid turn gets a network route. It reserves 12 credits
before dispatch, and its measured usage is priced with the frozen rate card; the
ledger refuses a reservation past the cap, starts a paired block only when every
remaining arm in it can be reserved, and stops on unknown usage. Attempt volumes
are per segment and removed even when an attempt fails. `--rehearsal`
runs the same stages with the turn answered by the loopback fixture and no
credentials. `Agent.Dockerfile` builds the agent image from the qualification
image plus the packed candidate and master. Unit checks: `test_paid_campaign.py`.

## Reproduce without a model service

Run from the repository root:

```powershell
python -m unittest discover -s bench/thol/qualification -p 'test_*.py' -v
python bench/thol/qualification/guarded_report.py --study bench/thol/qualification/610-report-inputs-v1.json --evidence <private-original-evidence> --output <new-report.json>
python bench/thol/qualification/source_inventory.py --matrix bench/thol/qualification/current-matrix.json --output <private-cache>
python bench/thol/qualification/prepare_context.py --cache <private-cache> --output <new-build-context>
docker build -t <qualification-image> <new-build-context>
```

The `610-codex-board/1` analysis verifies the original rows, contract and receipt
index against SHA-256 digests pinned in the reporter. Both the manifest and the
explicit `--rows`, `--contract` and `--hashes` arguments accept copies of those
files at other paths. Private per-turn receipts are required for a fresh verdict.
To validate different evidence, pass `--admission-only` with the three input paths
or a versioned study manifest declaring `"analysis": "evidence-admission/1"`.
The resulting report identifies the admission check and omits the historical cost gate.
The historical protocol, original results
and review tables are included in [the campaign archive](../campaigns/610-codex-board/).
The rewrite task and its fixture generator are in [the local task set](../local-tasks/).
The [earlier board setup](../campaigns/610-board/) records the origin of the
shared fixture volume. The historical Claude campaigns cited in the frozen
review are retained at [their original revision](https://github.com/ooples/token-optimizer-mcp/tree/dcfee734ce4194de1f990b24385b35f5af1b73cd/bench/thol/campaigns).

Activation mounts this directory read-only at `/qualification`, checksum-verified
native artifacts read-only at `/native`, and a fresh output directory at
`/evidence`. Always pass `--network none`. `QUALIFICATION_PRODUCTS` selects names;
`QUALIFICATION_NATIVE_CLIENT=1` enables the real-client/mock-provider check.
Optional `/native-built` supplies explicitly labelled source-built variants.
Keep each attempt directory; use a new name after changing a probe.

Archives, binaries, build caches, private prompts and models stay outside git.
Published evidence contains generated fixture data and public vendor metadata.
The historical runner/report remain frozen for reproduction and must not be used
to bypass the current spending hold.
