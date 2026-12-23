# Issue #357 enforcement campaign

The target is a task-mean cost ratio strictly below 0.810 with enforcement
enabled. The default is now assist. The two-task Ledger result (0.889 for
enforce), the split #565 campaigns with default settings, the Codex credit
study and the recall tests answer different questions. None verifies #357.

The first four segments in the original harness (5859c90d) define the 16
tasks. Run three repetitions of both arms in the committed order on a single
clean build and a fresh results volume. Keep the client, model, fixtures and
image unchanged for all segments. The Docker runtime label identifies the
seed directory. Record the actual tree from the provenance file.

Before any paid run, check the installed server's tool inventory and confirm
that the PreToolUse hook denies an oversized read with a working smart_read
alternative in the real client. Save that evidence with the campaign. A mode
setting alone cannot prove that enforcement ran.

## Running the campaign

The local enforcement manifest is deliberately marked unverified upstream.
The command opts into that manifest after the registration and refusal checks
above. It keeps the MCP health check enabled and stops on the first client
error so an exhausted subscription cannot consume the rest of the plan.

These commands incur model usage. Run from the repository root with an
approved budget and a new volume name for each candidate.

```bash
npm run bench:build
ARMS=control,token-optimizer-enforce REPS=3 SEGMENTS_MAX=4 \
  ARM_ORDER_FILE=bench/thol/campaigns/357-enforce/arm-order.json \
  RESULTS_VOLUME=thol-357-$(git rev-parse --short HEAD) bash bench/thol/run-campaign.sh \
  --allow-unverified --max-consecutive-errors 1
```

## Offline scoring

With the dedicated volume's results.sqlite copied locally, run
`python bench/thol/enforcement_score.py path/to/results.sqlite`. The script
checks all 96 rows, reports both correctness scores and computes the arithmetic
mean of the 16 per-task cost ratios. A failed verification still costs money.
Missing, duplicate, extra, unbilled or errored runs invalidate the comparison.
Exit code 2 means invalid evidence, 1 means the numeric target was missed,
and 0 means the cost threshold was crossed. Inspect correctness, provenance
and live enforcement evidence before drawing conclusions or closing #357.
