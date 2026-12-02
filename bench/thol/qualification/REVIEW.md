# Adversarial follow-up: from closed admission to a pre-registered paid campaign

The completed paid study still fails its original cost gate, and its 170 rows,
success thresholds, estimated credits and candidate identity are unchanged. The
conditions below were the reasons admission stayed closed; each now has a
recorded disposition, and the maintainer authorized a new paid campaign capped at
$100 (2026-12-02), pre-registered in [PAID-PREREGISTRATION.md](PAID-PREREGISTRATION.md).

## Findings addressed in this follow-up

1. **Missing receipts and impossible scores could reach reporting.** The guarded
   entry point now requires independent evidence admission. Negative controls
   cover absent hooks/settings/classification, wrong live model, mismatched
   provenance/usage/hash, duplicates, nonfinite/out-of-range scores, inconsistent
   success flags, omitted original fields and malformed identities. Unreadable
   input also replaces a stale prior verdict. All 170 original rows still pass
   admission and yield the unchanged failed cost gate.
2. **Setup, failures and unknown exposure were not treated consistently.** The
   lifecycle library retains every attempt, counts known setup/failure costs,
   marks unknown usage explicitly, journals dispatch first, rejects higher caps
   on resume and prevents further dispatch after a failure or interruption.
   This is tested groundwork; it is not yet an integrated paid supervisor.
3. **Final workspaces were lost and graders were visible to the agent.** Retained
   archives have per-file/archive hashes and corruption detection. The actual
   17 frozen task fixtures now prepare and regrade identically twice with a clean
   synthetic agent unable to see truth. A known-positive/negative grader control
   also discriminates 1 from 0. The production client image still needs this
   boundary; the old THOL image contains grader material and is used only for
   preparation/grading, never as the isolated agent in this rehearsal.
4. **Installer exit status overstates activation.** Caveman returned exit zero
   after a skills-install failure. Codex parsed empty homes successfully even
   when no integration had been installed. The other token-optimizer installer
   detected no Codex until its documented AGENTS.md marker existed. Admission
   now reports configuration, real-client receipts and known behavior separately.
5. **Synthetic hooks were insufficient evidence of native client wiring.** The
   real Codex CLI now talks to a loopback protocol fixture with no credentials
   and Docker networking disabled. It must execute the known file read and
   finish a turn on the same requested model/effort. Audited vendor commands
   prove actual native-hook execution. Project integrations require explicit
   trust inside the disposable fixture; Graphify otherwise looked installed
   while Codex disabled its configuration. Synthetic protocol usage is labelled
   and excluded from every cost result.
6. **Compatibility and version labels need independent checks.** Edgee's musl
   release fixes the old glibc startup failure, but gateway/account routing is
   still pending. Official tokf/TRS binaries fail on this image's glibc; unmodified
   official source was compiled in network-denied layers and is recorded as a
   separate source-built variant. Pyra's v1.1.0 binary says `dev`; npm
   token-optimizer 0.2.2 says v0.2.1 in help. These discrepancies remain visible.
   tokf's CLI release is `tokf-v0.2.54`, not its catalog-types release.
7. **Same-name packages are not identity evidence.** PyPI's `copium` belongs to
   Bobronium, whereas this field specifies iKislay/copium. It was not substituted.
   withmewtwo/token-slayer remains unresolved; an unrelated same-name repository
   was not used. Missing registry distributions are recorded rather than replaced.
8. **A marker anywhere in a payload is a weak correctness check.** Headroom's
   compression fixture now requires the full failure line in the matching tool
   result. A negative control retains the same marker only in the user prompt
   and must fail. Routing/model/effort changes and no reduction must also fail.
   Wrapper persistence is reported, and disposable Docker teardown bounds it.

## Pre-dispatch conditions and their dispositions

- **Field admission.** Network-denied real-Codex requalification (v10/v11
  activation evidence) admitted 15 products: code-review-graph, codegraph,
  graphify, lean-ctx, lm-resizer, memphis, ponytail, rtk, squeez, talk-tight,
  token-optimizer (npm), tokenade, tokenjuice, tokf, trs. graphify and headroom
  first failed as the bench user because uv kept its Pythons under /root; the rig
  now installs them to /usr/local/uv-python. trs's release binary needs GLIBC
  2.43, so it is built from source with a recorded receipt. Every other entry
  keeps its reason in [the full matrix](results-v1/STATUS.md) and the
  pre-registration; no upstream badge excludes a product.
- **Claude-mem and token-saving-hooks-codex** stay unadmitted with their recorded
  failures (offline tree-sitter preparation; legacy `[[hooks]]` rejected by Codex
  0.169.0). Neither was patched into a different product.
- **Production agent image and runner.** `Agent.Dockerfile` (`thol-agent:v2`)
  holds no rig, verifier or generator; `paid_campaign.py` runs every attempt as
  supervised, network-scoped Docker stages with retained-workspace double grading.
  The lifecycle ledger reserves credits before dispatch, charges unknown usage at
  the reservation, refuses a turn past the cap, and blocks a new segment while an
  attempt is unreconciled.
- **Rehearsal without a model service.** `--rehearsal` runs the same pipeline
  against `mock_codex.py` with the network denied. It found and fixed a real
  defect before any spend: Codex gives MCP servers a whitelisted environment, so
  the first-party launcher never saw its runtime and npm-installed the published
  package. A rehearsal turn that does not complete now ends the segment.
- **Arm evidence.** Every installed command hook is wrapped by
  `audit_command.py`; setup failures, hook calls and hook failures are per-row
  fields. Product-specific evidence is the arm's own documented installer recipe
  in `arms.py`, the same as admission.
- **Arms and tasks.** A true no-optimizer `control`, the amended `candidate`, and
  shipped `master` as a third first-party arm. Two local tasks add the EXPLAIN and
  UNKNOWN categories, with known-positive/negative verifier controls.
- **Scope and exposure.** 18 arms x 19 tasks x 2 repetitions (684 turns) under a
  2,500-credit cap. The rate-card estimate is about 1,500-1,600 credits; the cap
  is binding and the estimate is not an invoice.

## Product and independent-label status

[PR #613](https://github.com/ooples/token-optimizer-mcp/pull/613) fixes qualified
Python anchors with 72 focused checks. The three ordinary JavaScript anchor
failures arise from unrooted fixtures; the failed smart_edit request used an
overescaped regex and a one-line search range. Those caller/fixture failures
must not be repaired by guessing edits or weakening containment.

[PR #610](https://github.com/ooples/token-optimizer-mcp/pull/610) is still draft
at c2608974. Its survey override is removed and the amended tree is unmeasured.
The original Node 26 crash-recovery CI failure is retained; the exact case passed
locally on Node 22 and Node 26.13.1, and the CI rerun passed. This is intermittent
evidence, not a demonstrated root-cause fix.

[PR #611](https://github.com/ooples/token-optimizer-mcp/pull/611) remains frozen
at 09eff404. The private model hash is unchanged:
`db4ed62e32a0ee4e20df8ed495df5a20248756cad763aa16dde77b0e99147ef3`.
The initial 39 labels are development data. The fresh 30-item session-disjoint
validation has no collected labels yet; the first three interactive questions
are pending. No human accuracy pass is claimed, and no retraining/rebase occurred.
