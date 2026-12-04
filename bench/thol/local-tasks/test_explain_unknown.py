"""Verifier controls for the EXPLAIN and UNKNOWN local tasks.

Each verifier must give an untouched workspace 0 and a known-correct solution
1, and partial or overreaching answers must not reach 1.
"""
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
import tempfile
import unittest

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
from gen_explain_unknown import generate  # noqa: E402

VLIB = '''import json, os, re, subprocess, sys, hashlib
from pathlib import Path
WS = Path(os.environ["WORKSPACE"]); TRUTH_DIR = Path(os.environ["TRUTH_DIR"]); ANSWER_FILE = os.environ.get("ANSWER_FILE", "")
def answer():
    try: return Path(ANSWER_FILE).read_text()
    except OSError: return ""
def truth(name): return json.loads((TRUTH_DIR / name).read_text())
def emit(score, detail=""):
    print(f"score={max(0.0, min(1.0, score)):.4f}"); sys.exit(0)
def run(cmd, cwd=None, timeout=300): return subprocess.run(cmd, cwd=str(cwd or WS), timeout=timeout, capture_output=True, text=True)
def hashes_intact(ws, hashes): return all((ws / n).is_file() and hashlib.sha256((ws / n).read_bytes()).hexdigest() == h for n, h in hashes.items())
'''

FIXED_TOTALS_MODULE = '''from datetime import date, timedelta
from decimal import ROUND_HALF_UP, Decimal


def month_bounds(year, month):
    start = date(year, month, 1)
    following = date(year + (month == 12), month % 12 + 1, 1)
    return start, following - timedelta(days=1)


def line_amount(hours, rate):
    return (Decimal(hours) * Decimal(rate)).quantize(Decimal("0.01"), rounding=ROUND_HALF_UP)


def month_total(entries, year, month):
    start, end = month_bounds(year, month)
    total = Decimal("0")
    for entry in entries:
        if start <= entry["date"] <= end:
            total += line_amount(entry["hours"], entry["rate"])
    return total
'''


class LocalTaskControls(unittest.TestCase):
    def setUp(self):
        self.root = Path(tempfile.mkdtemp(prefix='local-task-controls-'))
        self.addCleanup(shutil.rmtree, self.root, ignore_errors=True)
        tasks = self.root / 'tasks'
        shutil.copytree(HERE / 'tasks', tasks)
        (tasks / '_vlib.py').write_text(VLIB)
        self.out = self.root / 'fixtures' / 'out'
        self.truth = self.root / 'fixtures' / 'truth'
        self.assertEqual(sorted(generate(self.out, self.truth)), ['explain-scheduler-py', 'unknown-totals-py'])
        self.assertEqual(generate(self.out, self.truth), [])

    def score(self, task, fixture, answer='', edit=None):
        workspace = self.root / ('ws-' + task)
        shutil.rmtree(workspace, ignore_errors=True)
        shutil.copytree(self.out / fixture, workspace)
        if edit:
            edit(workspace)
        answer_file = self.root / 'answer.txt'
        answer_file.write_text(answer)
        env = dict(os.environ, WORKSPACE=str(workspace), ANSWER_FILE=str(answer_file), TRUTH_DIR=str(self.truth))
        result = subprocess.run([sys.executable, str(self.root / 'tasks' / task / 'verify.py')], env=env,
                                capture_output=True, text=True, timeout=120)
        self.assertEqual(result.returncode, 0, result.stderr)
        return float(re.search(r'^score=([\d.]+)', result.stdout, re.M).group(1))

    def test_explain_scores_the_answer_lines(self):
        task, fixture = 'code-explain-scheduler-py', 'explain-scheduler-py'
        right = 'The queue...\nQ1: 25\nQ2: 4\nQ3: cancelled\nQ4: job-alpha\n'
        self.assertEqual(self.score(task, fixture), 0)
        self.assertEqual(self.score(task, fixture, right), 1)
        self.assertEqual(self.score(task, fixture, '**Q1:** 25 seconds\n**Q2:** 4\nQ3: `cancelled`\nQ4: job-alpha\n'), 1)
        # The naive readings: MAX_ATTEMPTS taken at face value, the third failure's delay, raw priority order.
        self.assertEqual(self.score(task, fixture, 'Q1: 67\nQ2: 5\nQ3: exhausted\nQ4: job-bravo\n'), 0)
        self.assertEqual(self.score(task, fixture, 'Q1: 25\nQ2: 4\nQ3: cancelled\nQ4: job-alpha or job-bravo\n'), .75)
        # A reason after the answer is not a second answer: these are #614 paid-campaign replies, scored 0.75
        # for naming job-bravo in the reason, and the same shape on Q1-Q3.
        explained = ('Q1: 25 seconds (7 x 3 + 2 x 2)\nQ2: 4 attempts, five minus one reserved\n'
                     'Q3: cancelled -- the dependency is exhausted\n'
                     'Q4: job-alpha (effective priority 3 versus job-bravo’s 6)\n')
        self.assertEqual(self.score(task, fixture, explained), 1)
        self.assertEqual(self.score(task, fixture, right.replace('Q4: job-alpha', 'Q4: job-alpha; job-bravo has 6')), 1)
        # A hedge is still wrong with a reason after it.
        self.assertEqual(self.score(task, fixture, 'Q1: 25 or 67 (depends)\nQ2: 4/5\nQ3: cancelled or exhausted, see deps\n'
                                                   'Q4: job-alpha or job-bravo (tie)\n'), 0)
        self.assertEqual(self.score(task, fixture, right, lambda ws: (ws / 'scheduler/limits.py').write_text('CAP = 1\n')), 0)

    def test_unknown_scores_hidden_months(self):
        task, fixture = 'code-unknown-totals-py', 'unknown-totals-py'
        self.assertEqual(self.score(task, fixture), 0)
        self.assertEqual(self.score(task, fixture, edit=lambda ws: (ws / 'billing.py').write_text(FIXED_TOTALS_MODULE)), 1)
        boundary_only = lambda ws: (ws / 'billing.py').write_text(
            (ws / 'billing.py').read_text().replace('<= entry["date"] < end', '<= entry["date"] <= end'))
        self.assertAlmostEqual(self.score(task, fixture, edit=boundary_only), 2 / 6, places=4)
        rounding_only = lambda ws: (ws / 'billing.py').write_text(FIXED_TOTALS_MODULE.replace('<= end:', '< end:'))
        self.assertEqual(self.score(task, fixture, edit=rounding_only), 0)
        # The prompt says to make report.py agree, so a correct fix inside report.py scores 1 too.
        self.assertEqual(self.score(task, fixture, edit=lambda ws: (ws / 'report.py').write_text(
            (ws / 'report.py').read_text().replace('from billing import month_total', FIXED_TOTALS_MODULE))), 1)
        # Printing the visible export instead of computing does not pass.
        self.assertEqual(self.score(task, fixture, edit=lambda ws: (ws / 'report.py').write_text(
            'print(open("data/billing_export.csv").read().replace(",", " "))\n')), 0)

    def test_the_visible_quarter_disagrees_until_fixed(self):
        workspace = self.root / 'visible'
        shutil.copytree(self.out / 'unknown-totals-py', workspace)
        report = lambda: subprocess.run([sys.executable, 'report.py'], cwd=workspace, capture_output=True,
                                        text=True, check=True).stdout.split()
        export = (workspace / 'data/billing_export.csv').read_text().split()[1:]
        expected = [part for line in export for part in line.split(',')]
        self.assertNotEqual(report(), expected)
        (workspace / 'billing.py').write_text(FIXED_TOTALS_MODULE)
        self.assertEqual(report(), expected)


if __name__ == '__main__':
    unittest.main()
