"""Scores the reconciliation by what report.py prints for hidden entries.

The prompt asks for report.py to agree with billing, so the verifier grades
report.py itself, wherever the fix was made (billing.py or report.py). Each
hidden entry set replaces data/entries.csv in a scratch copy of the workspace,
and `python report.py` must print each month of the quarter with its correct
total. Every hidden month has a month-end entry the shipped code drops, so an
untouched workspace scores 0. The score is the fraction of the six hidden
months printed to the cent.
"""
import re
import shutil
import subprocess
import sys
import tempfile
from decimal import Decimal, InvalidOperation
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from _vlib import WS, emit, truth  # noqa: E402

t = truth("code-unknown-totals-py.json")
if not (WS / "report.py").is_file():
    emit(0.0, "report.py is missing")
LINE = re.compile(r"(2026-0[123])\D.*?(-?\d+(?:\.\d+)?)\s*$")
right, details = 0, []
total = sum(len(s["totals"]) for s in t["sets"])
for number, hidden in enumerate(t["sets"]):
    with tempfile.TemporaryDirectory() as scratch:
        copy = Path(scratch) / "ws"
        shutil.copytree(WS, copy, symlinks=True, ignore=shutil.ignore_patterns(".git"))
        (copy / "data").mkdir(exist_ok=True)
        (copy / "data" / "entries.csv").write_text(hidden["entries"], encoding="utf-8")
        try:
            r = subprocess.run([sys.executable, "report.py"], cwd=str(copy), capture_output=True, text=True,
                               timeout=120)
            out = r.stdout if r.returncode == 0 else ""
        except subprocess.TimeoutExpired:
            out = ""
    printed = {}
    for line in out.splitlines():
        match = LINE.search(line.strip())
        if match:
            try:
                printed[match.group(1)] = Decimal(match.group(2)).quantize(Decimal("0.01"))
            except InvalidOperation:
                pass
    for month, expected in hidden["totals"].items():
        ok = printed.get(month) == Decimal(expected)
        right += ok
        details.append(f"set {number + 1} {month}: expected {expected} got {printed.get(month)}")
emit(right / total, "\n".join(details))
