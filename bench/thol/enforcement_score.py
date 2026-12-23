"""Offline numeric check for #357. Use one dedicated THOL results database."""
import argparse
from contextlib import closing
from fractions import Fraction
import json
from pathlib import Path
import sqlite3
import statistics
import sys

ARMS = ("control", "token-optimizer-enforce")
# Segments 1-4 of the original campaign at 5859c90d. Keep this list fixed even
# if the general runner changes its task selection.
TASKS = (
    "code-bugfix-py", "code-refactor-split-py", "log-needle-zh", "code-iterate-tests",
    "code-feature-js", "code-migration-py-xl", "code-migration-py", "code-feature-validate-py",
    "seo-audit", "report-pdf", "code-overview-cobra", "code-settings-inventory-django",
    "code-comprehension-django", "code-debug-pipeline-py", "code-debug-ledger-py",
    "code-debug-cascade-py",
)
REPS = range(1, 4)
TARGET = Fraction("0.810")


def evaluate(rows):
    expected = {(arm, task, rep) for arm in ARMS for task in TASKS for rep in REPS}
    cells = {}
    for arm, task, rep, status, cost, score in rows:
        key = arm, task, rep
        if key not in expected:
            raise ValueError(f"duplicate or unexpected measurement {key}")
        expected.remove(key)
        if (status != "ok" or not isinstance(cost, (float, int)) or
                not 0 < cost < float("inf") or not isinstance(score, (float, int)) or
                not 0 <= score <= 1):
            raise ValueError(f"unusable status, cost or score for {key}")
        cells[key] = Fraction(str(cost)), score
    if expected:
        raise ValueError(f"missing {len(expected)} measurements, including {min(expected)}")

    # Same rep count on both sides, so the ratio of sums is the ratio of means.
    def total(arm, task):
        return sum(cells[arm, task, rep][0] for rep in REPS)

    ratios = {t: total(ARMS[1], t) / total(ARMS[0], t) for t in TASKS}
    ratio = statistics.mean(ratios.values())
    return {
        "runs": len(cells),
        "mean_score": {arm: statistics.mean(cells[arm, t, r][1] for t in TASKS for r in REPS)
                       for arm in ARMS},
        "cost_by_task_vs_control": {t: float(v) for t, v in ratios.items()},
        "task_mean_cost_ratio": float(ratio),
        "below_0.810": ratio < TARGET,
    }


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("database", type=Path)
    args = parser.parse_args()
    try:
        uri = args.database.resolve().as_uri() + "?mode=ro"
        with closing(sqlite3.connect(uri, uri=True)) as db:
            result = evaluate(db.execute(
                "SELECT competitor, task, rep, status, total_cost_usd, score FROM runs"))
    except (ValueError, sqlite3.Error) as error:
        print(f"No verdict: {error}", file=sys.stderr)
        return 2
    print(json.dumps(result, indent=2))
    return 0 if result["below_0.810"] else 1


if __name__ == "__main__":
    sys.exit(main())
