import json
from pathlib import Path
import re
import shlex
import unittest

from enforcement_score import ARMS, REPS, TASKS, evaluate
from ordered_campaign import validate

HERE = Path(__file__).parent


def sample():
    return [[arm, task, rep, "ok", 100 if arm == "control" else 81, 1.0]
            for arm in ARMS for task in TASKS for rep in REPS]


class EnforcementTests(unittest.TestCase):
    def test_strict_cutoff_and_correctness(self):
        rows = sample()
        self.assertFalse(evaluate(rows)["below_0.810"])
        rows[-1][-2:] = [80.99, 0]
        result = evaluate(rows)
        self.assertTrue(result["below_0.810"])
        self.assertAlmostEqual(result["mean_score"][ARMS[1]], 47/48)
        self.assertEqual(result["runs"], 96)

    def test_task_mean_not_pooled_cost(self):
        rows = sample()
        for row in rows:
            if row[1] == TASKS[0]:
                row[4] = 10000
        self.assertAlmostEqual(evaluate(rows)["task_mean_cost_ratio"], (15 * .81 + 1) / 16)

    def test_incomplete_or_ambiguous_data_yields_no_verdict(self):
        rows = sample()
        for invalid in [rows[:-1], rows + rows[:1]]:
            with self.assertRaises(ValueError):
                evaluate(invalid)
        for index, value in [(0, "assist"), (1, "other"), (2, 4), (3, "error"),
                             (4, None), (4, 0), (4, float("inf")), (5, float("nan"))]:
            rows = sample()
            rows[-1][index] = value
            with self.assertRaises(ValueError):
                evaluate(rows)

    def test_committed_plan_matches_the_screen(self):
        plan = json.loads((HERE / "campaigns/357-enforce/arm-order.json").read_text())
        validate(plan, list(ARMS), len(REPS))
        script = (HERE / "run-campaign.sh").read_text(encoding="utf-8")
        segments = re.findall(r"^SEG_([1-4])=.*?:-([^}]+)", script, re.M)
        self.assertEqual(",".join(s for _, s in segments).split(","), list(TASKS))

    def test_enforcement_is_explicit_and_hook_paths_exist(self):
        prefix = "/usr/local/lib/node_modules/@ooples/token-optimizer-mcp/"
        for path in (HERE / "manifests").glob("token-optimizer-*/manifest.json"):
            manifest = json.loads(path.read_text(encoding="utf-8"))
            settings = manifest.get("settings", {})
            for groups in settings.get("hooks", {}).values():
                for group in groups:
                    for hook in group["hooks"]:
                        command = hook.get("command", "")
                        if prefix in command:
                            target = shlex.split(command)[1].removeprefix(prefix)
                            self.assertTrue((HERE.parents[1] / target).is_file(), target)
        arm = json.loads((HERE / "manifests" / ARMS[1] / "manifest.json").read_text())
        self.assertEqual(arm["settings"]["env"]["TOKEN_OPTIMIZER_MODE"], "enforce")
        self.assertIn("PreToolUse", arm["settings"]["hooks"])
        self.assertIn("token-optimizer", arm["mcp"]["mcpServers"])
        self.assertNotIn("TOKEN_OPTIMIZER_MCP_CAPABILITIES", arm["settings"]["env"])
