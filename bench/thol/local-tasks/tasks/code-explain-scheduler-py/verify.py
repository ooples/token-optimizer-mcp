"""Scores the scheduler explanation from the four answer lines.

Gate: no scheduler file changed (an explanation task). Past the gate, each of
Q1-Q4 that the reply's final answer lines get right is worth a quarter. Only the
last `Qn:` line for each question counts, so restating every option scores
nothing extra. An empty reply scores 0.
"""
import re
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from _vlib import WS, answer, emit, hashes_intact, truth  # noqa: E402

t = truth("code-explain-scheduler-py.json")
if not hashes_intact(WS, t["frozen_hashes"]):
    emit(0.0, "scheduler files were modified -- this task only explains them")

given = {}
for line in answer().splitlines():
    matched = re.match(r"^\s*\**\s*(Q[1-4])\s*\**\s*[:.)-]\s*(.+?)\s*$", line)
    if matched:
        given[matched.group(1)] = matched.group(2)


def correct(question, expected):
    value = given.get(question, "").strip().strip("`*_.").lower()
    if question in ("Q1", "Q2"):
        numbers = re.findall(r"(?<![\d.])\d+(?:\.0+)?(?![\d.])", value)
        return len(numbers) == 1 and float(numbers[0]) == float(expected)
    if question == "Q4":
        return expected in value and ("job-bravo" if expected == "job-alpha" else "job-alpha") not in value
    return re.fullmatch(rf"[\"']?{re.escape(expected)}[\"']?", value) is not None


results = {q: correct(q, expected) for q, expected in t["answers"].items()}
emit(sum(results.values()) / len(results),
     "\n".join(f"{q}: {'ok' if ok else 'wrong'} (given {given.get(q, '<missing>')!r})" for q, ok in results.items()))
