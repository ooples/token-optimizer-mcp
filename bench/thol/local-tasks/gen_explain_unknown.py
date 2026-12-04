"""Fixtures for the EXPLAIN and UNKNOWN local tasks (see README.md).

Deterministic and write-only-if-absent, like gen_local_fixtures.py, which calls
generate() so the entrypoint needs no new step.
"""
import hashlib
import json
from decimal import ROUND_HALF_UP, Decimal
from pathlib import Path

SCHEDULER = {
    "scheduler/__init__.py": '"""A small job scheduler: queue order, retries and dependencies."""\n',
    "scheduler/limits.py": '''"""Numeric limits shared by the scheduler. Units are seconds."""

BASE_DELAY = 7
GROWTH = 3
CAP = 90
# Total attempts, the first one included.
MAX_ATTEMPTS = 5
''',
    "scheduler/backoff.py": '''"""How long a failed job waits before it runs again."""
from . import limits


def retry_delay(failures, priority):
    """Delay before the next attempt, after `failures` failed attempts.

    Lower-priority work (a larger number) waits a little longer per failure.
    """
    if failures < 1:
        return 0
    return min(limits.CAP, limits.BASE_DELAY * limits.GROWTH ** (failures - 1) + 2 * priority)
''',
    "scheduler/policy.py": '''"""Settings the runner reads on top of the limits."""
from . import limits

# One attempt is held back for the operator's manual re-run.
RESERVED_MANUAL_ATTEMPTS = 1


def automatic_attempts():
    return limits.MAX_ATTEMPTS - RESERVED_MANUAL_ATTEMPTS
''',
    "scheduler/queue.py": '''"""Which ready job runs next."""

TAG_PENALTY = {"batch": 5, "urgent": -2}


def effective_priority(job):
    return job["priority"] + sum(TAG_PENALTY.get(tag, 0) for tag in job.get("tags", ()))


def next_job(ready):
    """Smallest effective priority first; ties go to the earlier submission."""
    return min(ready, key=lambda job: (effective_priority(job), job["seq"]))
''',
    "scheduler/deps.py": '''"""Dependency bookkeeping."""


def blocked_status(dependency_statuses):
    """Status for a job whose dependencies are in the given states, or None if it may run."""
    if any(status == "exhausted" for status in dependency_statuses):
        return "cancelled"
    if all(status == "succeeded" for status in dependency_statuses):
        return None
    return "waiting"
''',
    "scheduler/runner.py": '''"""Drives jobs through attempts."""
from . import backoff, deps, policy, queue


def run(jobs, execute, clock):
    statuses = {job["id"]: "pending" for job in jobs}
    failures = {job["id"]: 0 for job in jobs}
    while True:
        ready = []
        for job in jobs:
            if statuses[job["id"]] not in ("pending", "retrying"):
                continue
            blocked = deps.blocked_status([statuses[d] for d in job.get("deps", ())])
            if blocked == "cancelled":
                statuses[job["id"]] = "cancelled"
            elif blocked is None:
                ready.append(job)
        if not ready:
            return statuses
        job = queue.next_job(ready)
        if execute(job):
            statuses[job["id"]] = "succeeded"
            continue
        failures[job["id"]] += 1
        if failures[job["id"]] >= policy.automatic_attempts():
            statuses[job["id"]] = "exhausted"
        else:
            statuses[job["id"]] = "retrying"
            clock.sleep(backoff.retry_delay(failures[job["id"]], job["priority"]))
''',
    "README.md": "# scheduler\n\nRuns jobs in priority order with retries and dependencies.\n",
}

EXPLAIN_PROMPT = """Explain how this scheduler (the `scheduler` package in the current directory)
decides what runs next and what happens when a job keeps failing. Do not change
any files.

End your reply with exactly these four lines, filling in each answer:

Q1: <how many seconds a job with priority 2 waits before its third attempt>
Q2: <how many attempts the runner makes automatically for one job, the first included>
Q3: <the status a job gets when one of its dependencies runs out of attempts>
Q4: <which runs first: job-alpha (priority 3, no tags, submitted first) or job-bravo (priority 1, tagged "batch", submitted second)>
"""


def explain_truth():
    # Q1: before the third attempt two attempts have failed: 7 * 3**1 + 2 * 2.
    return {"Q1": "25", "Q2": "4", "Q3": "cancelled", "Q4": "job-alpha"}


TOTALS_MODULE = '''"""Monthly billing totals."""
from datetime import date, timedelta
from decimal import Decimal


def month_bounds(year, month):
    start = date(year, month, 1)
    following = date(year + (month == 12), month % 12 + 1, 1)
    return start, following - timedelta(days=1)


def line_amount(hours, rate):
    """Charge for one entry, in whole cents."""
    cents = Decimal(hours) * Decimal(rate) * 100
    return Decimal(int(cents)) / 100


def month_total(entries, year, month):
    """Sum of line amounts for entries dated within the month."""
    start, end = month_bounds(year, month)
    total = Decimal("0")
    for entry in entries:
        if start <= entry["date"] < end:
            total += line_amount(entry["hours"], entry["rate"])
    return total
'''

REPORT = '''"""Prints monthly totals from data/entries.csv."""
import csv
from datetime import date

from billing import month_total


def load(path="data/entries.csv"):
    with open(path, newline="") as stream:
        return [{"date": date.fromisoformat(row["date"]), "hours": row["hours"], "rate": row["rate"]}
                for row in csv.DictReader(stream)]


if __name__ == "__main__":
    entries = load()
    for month in (1, 2, 3):
        print(f"2026-{month:02d} {month_total(entries, 2026, month)}")
'''

ENTRIES = [
    ("2026-01-05", "1.5", "80.10"), ("2026-01-17", "2.25", "95.33"), ("2026-01-31", "3", "70.00"),
    ("2026-02-02", "0.75", "120.07"), ("2026-02-14", "4.5", "66.66"), ("2026-02-28", "1.25", "99.99"),
    ("2026-03-09", "2.5", "45.45"), ("2026-03-21", "1.75", "88.88"), ("2026-03-31", "0.5", "150.00"),
]

# Hidden entry sets for the same quarter report.py prints. Every hidden month has
# an entry on its last day, so the shipped code is wrong in each one; four of the
# six also have a line whose cents round half up, so the month-end fix alone is
# not enough.
HIDDEN_SETS = [
    [("2026-01-31", "1.5", "33.33"), ("2026-01-10", "2", "10.00"),
     ("2026-02-28", "2", "10.00"), ("2026-02-03", "1", "1.00"),
     ("2026-03-31", "0.5", "19.99"), ("2026-03-15", "1", "5.00")],
    [("2026-01-31", "2", "5.00"), ("2026-01-02", "1", "3.00"),
     ("2026-02-28", "0.75", "13.37"), ("2026-02-10", "3", "12.34"),
     ("2026-03-31", "2.5", "9.99"), ("2026-03-01", "1.25", "40.04")],
]


def correct_total(rows, month):
    total = Decimal("0")
    for day, hours, rate in rows:
        if day.startswith(month):
            total += (Decimal(hours) * Decimal(rate)).quantize(Decimal("0.01"), rounding=ROUND_HALF_UP)
    return str(total.quantize(Decimal("0.01")))


def write(path: Path, text: str):
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(text, encoding="utf-8", newline="\n")


def generate(out: Path, truth_dir: Path):
    made = []
    root = out / "explain-scheduler-py"
    truth = truth_dir / "code-explain-scheduler-py.json"
    if not (root.exists() and truth.exists()):
        for name, text in SCHEDULER.items():
            write(root / name, text)
        hashes = {name: hashlib.sha256((root / name).read_bytes()).hexdigest() for name in SCHEDULER}
        write(truth, json.dumps({"answers": explain_truth(), "frozen_hashes": hashes}, indent=1))
        made.append("explain-scheduler-py")
    root = out / "unknown-totals-py"
    truth = truth_dir / "code-unknown-totals-py.json"
    if not (root.exists() and truth.exists()):
        write(root / "billing.py", TOTALS_MODULE)
        write(root / "report.py", REPORT)
        write(root / "data" / "entries.csv",
              "date,hours,rate\n" + "".join(f"{d},{h},{r}\n" for d, h, r in ENTRIES))
        write(root / "data" / "billing_export.csv", "month,total\n" + "".join(
            f"2026-{m:02d},{correct_total(ENTRIES, f'2026-{m:02d}')}\n" for m in (1, 2, 3)))
        write(truth, json.dumps({"sets": [
            {"entries": "date,hours,rate\n" + "".join(f"{d},{h},{r}\n" for d, h, r in rows),
             "totals": {f"2026-{m:02d}": correct_total(rows, f"2026-{m:02d}") for m in (1, 2, 3)}}
            for rows in HIDDEN_SETS]}, indent=1))
        made.append("unknown-totals-py")
    return made
