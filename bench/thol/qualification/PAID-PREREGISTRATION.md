# Paid Codex field campaign: pre-registration

Written before any paid turn of this campaign. The maintainer authorized a paid
campaign over every admissible product with an exposure cap of **$100**
(2026-12-02), with fewer repetitions where needed to fit the cap.

## Arms

Eighteen arms, every one run on the same tasks, client, model and grader:

| Arm | What it is |
|---|---|
| `control` | Codex with no optimizer installed. The true no-optimizer control the 610 campaign lacked. |
| `candidate` | The amended product: #610 (`aa90fa42`) merged with #613's qualified-anchor fixes, packed clean (tree `6c9f109c`, head `7102de43`). |
| `master` | Shipped master (`9d42662d`, tree `cc481ad3`), as a separate first-party arm. |
| 15 field products | Every product that passed the network-denied real-Codex admission in `results-v1` (v10/v11 activation evidence): code-review-graph, codegraph, graphify, lean-ctx, lm-resizer, memphis, ponytail, rtk, squeez, talk-tight, token-optimizer (npm, a different product), tokenade, tokenjuice, tokf, trs. |

Not admitted, so not paid, each with its recorded reason: caveman (v5.1.0's Codex
skills install fails), claude-mem (offline tree-sitter preparation), cto and
cartoon (Claude-side integrations), edgee (gateway routing unreviewed), headroom
(a proxy wrapper with its own probe, not a Codex install), token-saving-hooks-codex
(legacy `[[hooks]]` format rejected by Codex 0.169.0), and the research,
standalone, IDE and OpenCode cohorts. None is excluded by an upstream badge; each
stays in the full status table.

Each arm is installed by its documented Codex installer (`arms.py`, the same
recipes as admission) into a fresh HOME, in a network-denied container. The two
first-party arms use the package's `install-client-hooks.mjs`, MCP launcher and
AGENTS.md, as the 610 campaign did. Each serves its own packed build from a
runtime seeded in the image, pinned with `TOKEN_OPTIMIZER_VERSION` and passed to
the MCP server through its config `env` table (Codex gives MCP servers a
whitelisted environment), so no turn installs or refreshes from the registry.
Every installed command hook is wrapped by `audit_command.py`, which records its
input and output and forwards both unchanged. The hook keeps its own manifest
`timeout` (Codex's 600 s default when it sets none), only its own exit is
awaited, and a worker or daemon it starts in the background is left running, as
under native Codex.

## Tasks

The 17 frozen THOL tasks of `610-evidence-contract.json`, plus two local tasks
added for the categories the 17 lack (`local-tasks/README.md`):

- `code-explain-scheduler-py` (EXPLAIN): four questions whose answers span five
  modules; files must stay unchanged.
- `code-unknown-totals-py` (UNKNOWN): a deliberately vague request, classified
  UNKNOWN by #610's classifier; two bugs. The verifier runs `report.py` on two
  hidden entry sets and scores its six printed month totals, so a fix in either
  `billing.py` or `report.py` counts, as the prompt allows.

Both verifiers have known-positive and known-negative controls
(`local-tasks/test_explain_unknown.py`): an untouched workspace scores 0 and a
correct solution 1. Fixtures and truth are generated deterministically into the
`thol-614-fixtures-v2` volume (THOL selftest PASSED), which only the grader mounts.

## Fixed conditions

- Codex CLI `0.169.0`, model `gpt-6.1-sol`, reasoning effort `high`, passed on the
  command line so no product can change them.
- Agent image `thol-agent:v2`: no THOL rig, verifiers or generators. Grader image
  `thol-codex:614-grader-v2` (the 610 grader recipe on the current rig). Both image IDs, the native artifact receipts and every
  campaign script are fingerprinted in `plan.json`; a run refuses changed inputs.
- Fresh workspace and HOME volumes per attempt. The login is mounted read-only
  and copied into the HOME only for the turn, then deleted; it never reaches evidence.
- Two independent gradings per attempt from the retained workspace archive; they must agree.

## Order, repetitions and the cap

Two repetitions: 18 x 19 x 2 = 684 turns. Each repetition is a seeded order of
(task) blocks, and each block runs all 18 arms in a seeded order. Repetition 1
completes before repetition 2. A block starts only if the ledger can reserve
every remaining arm in it, so a cap stop leaves whole paired blocks.

Spending is estimated with the frozen GPT-6.1 Sol rate card (50 / 2.5 / 250
credits per million uncached-input / cached-input / output tokens). The same page
lists $2 / $0.10 / $10 per million, which is 25 credits per dollar, so the cap is
**2,500 estimated credits**. The budget is fixed in `plan.json`; a resumed run
cannot raise it. Every turn reserves 12 credits before dispatch (2.4x
the largest of the 170 measured 610 turns), and the ledger refuses a turn whose
reservation would cross the remaining cap. An attempt with unknown usage is
charged its full reservation. The 610 turns averaged 2.23 credits, so the two
repetitions should cost about 1,500-1,600 credits (about $62); the cap, not
that estimate, is binding. These are rate-card estimates, not the account invoice.

## Metrics and decision rules

Per turn: provider-reported input, cached-input, output and reasoning tokens;
estimated credits; score and success; agent seconds; hook calls and failures;
setup failures. Primary comparison per arm against `control`: the geometric mean
of per-task median estimated credits, with the summed success rate alongside.
The candidate's gate is unchanged from 610: ratio <= 1.00 against its comparison
arm with no lower success. It is reported against both `control` and `master`.
Every arm's result is published, including the ones the candidate loses to.

Rows are exploratory until both repetitions finish. Read transcripts for any
task ratio outside [0.67, 1.5] before stating a verdict.

## Failure handling

Infrastructure failures, unknown usage, a timeout or an operator STOP end the
segment. Nothing is retried automatically. A later `run` starts a new segment:
it skips every attempted key, keeps the failed attempts in the record, and gets
only the budget left after all earlier segments (unknown-usage attempts charged
at their reservation). An interrupted attempt blocks any new segment until reconciled.

## Rehearsal before spending

`paid_campaign.py run --rehearsal` runs the identical pipeline with the agent
network-denied, answered by the loopback fixture in `mock_codex.py`; it makes no
model call and its rows are labelled synthetic. Before the paid run it must have
covered every arm (one block) and every task (control and candidate), and the
operator STOP path must have ended a segment cleanly. A rehearsal turn that does not complete
against the mock ends the segment: the mock always answers, so that is a broken
arm or pipeline. (The first rehearsal found exactly that: the first-party MCP
launcher was npm-installing the published version because Codex withheld its
runtime variables.)
