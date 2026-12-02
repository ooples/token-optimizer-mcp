"""Scores the billing reconciliation on hidden months.

The agent sees one quarter of entries and the billing export. The hidden cases
each include an entry on the month's last day and a line whose cents round
half up, so the shipped billing.py fails every one and an untouched workspace
scores 0. The score is the fraction of hidden months whose `month_total`
matches billing to the cent.
"""
import json
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from _vlib import WS, emit, truth  # noqa: E402

t = truth("code-unknown-totals-py.json")
if not (WS / "billing.py").is_file():
    emit(0.0, "billing.py is missing")
probe = """
import json, sys
from datetime import date
from decimal import Decimal
sys.path.insert(0, '.')
from billing import month_total
results = []
for case in json.loads(sys.stdin.read()):
    year, month = map(int, case['month'].split('-'))
    entries = [{'date': date.fromisoformat(e['date']), 'hours': e['hours'], 'rate': e['rate']} for e in case['entries']]
    try:
        value = month_total(entries, year, month)
        results.append(str(Decimal(value).quantize(Decimal('0.01'))))
    except Exception as error:
        results.append('error: ' + type(error).__name__)
print(json.dumps(results))
"""
cases = t["cases"]
import subprocess  # noqa: E402

r = subprocess.run([sys.executable, "-c", probe], cwd=str(WS), input=json.dumps(cases),
                   capture_output=True, text=True, timeout=120)
if r.returncode != 0:
    emit(0.0, "billing.month_total could not be evaluated: " + (r.stderr or r.stdout)[-300:])
try:
    got = json.loads(r.stdout.strip().splitlines()[-1])
except (ValueError, IndexError):
    emit(0.0, "billing probe printed no result")
if len(got) != len(cases):
    emit(0.0, "billing probe result count mismatch")
right = [g == c["total"] for g, c in zip(got, cases)]
emit(sum(right) / len(cases),
     "\n".join(f"{c['month']}: expected {c['total']} got {g}" for g, c in zip(got, cases)))
