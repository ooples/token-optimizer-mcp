# Paid Codex field campaign: results

The campaign pre-registered in [PAID-PREREGISTRATION.md](PAID-PREREGISTRATION.md) ran to
completion on 2026-12-03. It covered 18 arms × 19 tasks × 2 repetitions (684 turns, in the
seeded paired order), for 1,304.8 estimated credits (about $52 of the $100 cap). Every turn
completed: no timeout, unknown usage, setup failure or hook failure. Both gradings agreed
on every attempt.

Evidence: [`paid-v1/rows.jsonl`](paid-v1/rows.jsonl) (one row per turn), the frozen plan
[`paid-v1/plan.json`](paid-v1/plan.json) (local mount paths shortened) and the explain-task
regrade [`paid-v1/regrade-explain-v3.jsonl`](paid-v1/regrade-explain-v3.jsonl).

## Every arm

The primary metric is the pre-registered one: the geometric mean, over the 19 tasks, of
each task's median estimated credits relative to the comparison arm. "Successes" counts
turns scoring 1.0. Mean tokens are per turn.

| Arm | Cost vs control | Cost vs master | Successes | Mean score | Credits | Mean input tokens | Mean output tokens |
|---|---:|---:|---:|---:|---:|---:|---:|
| `control` | 1.000 | 0.661 | 36/38 | 0.995 | 53.6 | 112,880 | 2,105 |
| `rtk` | 1.006 | 0.665 | 36/38 | 0.995 | 54.5 | 111,848 | 2,130 |
| `lm-resizer` | 1.046 | 0.692 | 36/38 | 0.995 | 55.8 | 104,689 | 2,016 |
| `tokenjuice` | 1.060 | 0.701 | 36/38 | 0.995 | 56.4 | 110,420 | 2,016 |
| `tokenade` | 1.065 | 0.704 | 36/38 | 0.995 | 56.1 | 123,437 | 2,114 |
| `talk-tight` | 1.127 | 0.745 | 36/38 | 0.995 | 59.3 | 115,186 | 2,178 |
| `squeez` | 1.160 | 0.767 | 36/38 | 0.995 | 62.9 | 134,990 | 2,573 |
| `codegraph` | 1.257 | 0.831 | 36/38 | 0.995 | 68.0 | 137,467 | 2,088 |
| `tokf` | 1.269 | 0.839 | 36/38 | 0.995 | 64.9 | 138,960 | 2,467 |
| `ponytail` | 1.293 | 0.855 | 36/38 | 0.995 | 65.2 | 122,437 | 2,228 |
| `candidate` | 1.410 | 0.932 | 35/38 | 0.993 | 70.2 | 179,836 | 2,082 |
| `master` | 1.512 | 1.000 | 36/38 | 0.995 | 78.4 | 196,161 | 2,260 |
| `trs` | 1.569 | 1.037 | 36/38 | 0.995 | 78.4 | 183,092 | 2,514 |
| `lean-ctx` | 1.643 | 1.086 | 36/38 | 0.995 | 81.2 | 187,114 | 2,438 |
| `token-optimizer` (npm) | 1.684 | 1.113 | 36/38 | 0.995 | 83.7 | 189,556 | 2,739 |
| `graphify` | 2.011 | 1.330 | 36/38 | 0.995 | 97.5 | 210,031 | 2,198 |
| `memphis` | 2.230 | 1.474 | 36/38 | 0.995 | 110.3 | 286,779 | 2,931 |
| `code-review-graph` | 2.232 | 1.476 | 36/38 | 0.995 | 108.3 | 260,265 | 2,526 |

No arm cost less than `control`. On these one-shot `codex exec` tasks every product added
cost, from `rtk`'s 0.6% to `code-review-graph`'s 2.2x. `report-pdf` scored 0.90 on every arm and
repetition, which accounts for both misses of every arm except the candidate.

## Verdict on the candidate

**The candidate fails its gate against both comparison arms.**

- Against `control`: cost ratio 1.41 (gate ≤ 1.00), and 35 successes against 36.
- Against `master`: cost ratio 0.93, which passes the cost test, but 35 successes against 36
  fail "no lower success". The one miss is `seo-audit` repetition 1 (0.92).

## Why the first-party arms cost more: the Stop-hook harvest turn

The pre-registration requires reading transcripts for any task whose candidate ratio
falls outside [0.67, 1.5] before a verdict is stated. Seven tasks did against `control`,
and one (`code-debug-pipeline-py`, 0.67) against `master`. Their transcripts and hook logs
show one dominant cause:

- On Codex, the token-optimizer Stop hook blocked the finish on **26 of 38** candidate turns
  and **27 of 38** master turns. It asked the model to "perform the semantic harvest" with
  `wiki_write`.
- Codex has no turn-evidence gate (that gate reads only Claude Code transcripts), so any turn
  with an edit was blocked.
- A block continues the turn, and the continuation re-reads the whole context. Blocked
  candidate turns averaged **2.02** credits against **1.46** for unblocked ones. `control`
  averaged 1.41.
- The continuation and the PostToolUse "Record what you work out" nudge produced 46 (candidate)
  and 51 (master) `wiki_write` calls across 38 throwaway workspaces.

Claude Code stopped taking this extra turn on 2026-10-21. It defers the nudge to the next
turn's first tool result. #628 extends that to Codex, and the follow-up campaign below measures it.

## A verifier defect, found and corrected

`code-explain-scheduler-py` (a local task added for this campaign) gave 0.75 to 9 of 36
attempts: both runs of `candidate` and `master`, and one each of `codegraph`, `ponytail`,
`token-optimizer`, `tokenade` and `tokf`.

- In every one of those 9, the answer was right. Every attempt on all 18 arms named `job-alpha`
  for Q4.
- Each of the 9 then gave a reason that mentioned the other job, as in
  "job-alpha (effective priority 3 versus job-bravo's 6)". The verifier's anti-hedging rule
  rejected any mention of the other job.

The verifier now scores the answer before its reason. The reason starts at a bracket,
semicolon, comma, dash or "because". A hedge ("job-alpha or job-bravo") is still wrong.
`local-tasks/test_explain_unknown.py` covers both cases, and the new cases fail on the old
verifier.

All 36 attempts were regraded from their retained workspaces with only the grader image
changed (`thol-codex:614-grader-v3`, the v2 grader plus this file). Both gradings agreed. The
table above uses the regraded scores, and the original scores remain in `rows.jsonl`. Cost
figures are unaffected.

## Follow-up: paired rerun of the harvest fix

Pre-registered here before any paid turn of it. Three arms (`control`, `candidate`, `master`),
the same 19 tasks, 2 repetitions (114 turns), seed `614-paid-v2`.

- `candidate` is master `6ce3e202` plus #628's single commit, packed clean (tree `85f63aba`).
- `master` is `6ce3e202` itself (tree `90ffd274`).
- Agent image `thol-agent:v3` and grader `thol-codex:614-grader-v3`. Everything else is as
  pre-registered: client, model, effort, rate card, reservation, ledger and failure handling.
- The cap is $40 (1,000 credits), inside the $100 authorization. The expected cost is about
  190 credits.
- The rehearsal covers all 57 (arm, task) pairs before spending.

Decision rules are unchanged: the candidate passes against an arm at a cost ratio ≤ 1.00
with no fewer successes, and is reported against both `control` and `master`.

### Result (`paid-v2`)

All 114 turns completed and were graded, for 189.2 credits (about $7.57). Evidence:
[`paid-v2/rows.jsonl`](paid-v2/rows.jsonl) and [`paid-v2/plan.json`](paid-v2/plan.json).

| Arm | vs `control` | vs `master` | Successes | Credits |
| --- | ---: | ---: | ---: | ---: |
| `control` | 1.000 | 0.739 | 36/38 | 53.9 |
| `candidate` | 1.297 | 0.958 | 36/38 | 66.7 |
| `master` | 1.354 | 1.000 | 36/38 | 68.6 |

#628 removed what it targeted. Stop-hook continuations went from 27 of 38 `master` turns
to 0 of 38 `candidate` turns. The candidate still **fails against `control`** (1.297).

The remaining cost is the in-turn recording ask: the "Record what you work out" guidance at
the first edit, and the edit-count nudge. Both were delivered on 26 of 38 candidate turns, and
the model answered them with `wiki_write` calls in the same turn.

- Candidate turns with a `wiki_write` cost 1.58× `control`; those without cost 1.01×.
- On `master` the split is 1.68× and 0.98×.

On 2026-12-03 the owner chose to make recording out-of-band only on clients whose harvest is
held. #632 removes both in-turn asks there, and `TOKEN_OPTIMIZER_HARVEST_TURN=1` restores
them.

## Follow-up 2: out-of-band recording only (#632)

The plan was frozen in `paid-v3/plan.json` before any paid turn; it is recorded here
afterwards. It used the same 19 tasks, 2 repetitions (114 turns), seed `614-paid-v3`,
agent image `thol-agent:v4` and grader `thol-codex:614-grader-v3`, with a $15 cap. The
decision rules are unchanged. A free rehearsal covered all 57 (arm, task) pairs first and
completed 18 of 18 clean.

- `candidate` is master `786e1679` (which includes #628) plus #632's commit `277f54e0`,
  packed clean (tree `ccfe6a20`).
- `master` is `786e1679` itself (tree `5b373042`).

### Result (`paid-v3`)

All 114 turns completed and were graded, for 173.5 credits (about $6.94). No turn hit a
timeout, unknown usage, setup failure or hook failure. Evidence:
[`paid-v3/rows.jsonl`](paid-v3/rows.jsonl) and [`paid-v3/plan.json`](paid-v3/plan.json).

| Arm | vs `control` | vs `master` | Successes | Credits |
| --- | ---: | ---: | ---: | ---: |
| `control` | 1.000 | 0.864 | 36/38 | 57.4 |
| `candidate` | **0.978** | **0.845** | 36/38 | 53.4 |
| `master` | 1.157 | 1.000 | 36/38 | 62.7 |

**The candidate passes its gate against both arms.** Its cost ratio is ≤ 1.00 against each,
with equal successes. The two misses per arm are the same `report-pdf` 0.90 in every arm.

- The candidate made no `wiki_write` calls, had no recording asks and no Stop-hook
  continuations. `master` delivered the recording ask on 26 of 38 turns, and the model made
  26 `wiki_write` calls.
- The candidate used the optimizer's read tools in place of shell commands: 32 `smart_glob`,
  28 `smart_grep` and 16 `smart_read` calls. Its mean was 4.5 shell commands per turn, against
  6.5 for `control`.
- Per task, the candidate was cheaper than `control` beyond the ±1.5× band on three tasks:
  `code-bugfix-py` 0.65, `code-settings-inventory-django` 0.62 and `report-pdf` 0.65. It was
  dearer on one, `code-migration-py-xl` 1.55.

The 0.978 against `control` is a pass by the pre-registered rule, not evidence of a saving at
this sample size. What the campaign shows is that #628 and #632 together bring the first-party
plugin from 1.41× no optimizer (`paid-v1`) to parity, at equal success.

Campaign total across `paid-v1`, `paid-v2` and `paid-v3`: 1,667.5 credits, about $66.70 of
the $100 authorization.
