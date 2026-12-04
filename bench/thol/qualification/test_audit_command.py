import base64
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import time
import unittest

HERE = Path(__file__).resolve().parent


def wrap(command, audit, timeout, payload='{"event":"x"}'):
    encoded = base64.b64encode(command.encode()).decode()
    started = time.monotonic()
    done = subprocess.run([sys.executable, str(HERE / 'audit_command.py'), encoded, str(audit), str(timeout)],
                          input=payload, capture_output=True, text=True, timeout=60)
    return done, time.monotonic() - started


@unittest.skipIf(os.name == 'nt', 'hooks run in the Linux agent container')
class AuditCommandTests(unittest.TestCase):
    def test_output_input_and_exit_pass_through_unchanged(self):
        with tempfile.TemporaryDirectory() as temporary:
            audit = Path(temporary) / 'audit.jsonl'
            done, _ = wrap('cat; echo err >&2; exit 3', audit, 30)
            self.assertEqual((done.returncode, done.stdout, done.stderr), (3, '{"event":"x"}', 'err\n'))
            row = json.loads(audit.read_text())
            self.assertEqual((row['exit_code'], row['input'], row['timeoutSeconds']), (3, '{"event":"x"}', 30))

    def test_a_background_worker_survives_a_successful_hook_and_does_not_block_it(self):
        with tempfile.TemporaryDirectory() as temporary:
            audit, alive = Path(temporary) / 'audit.jsonl', Path(temporary) / 'alive'
            done, seconds = wrap(f'(sleep 2; touch {alive}) & echo started', audit, 30)
            self.assertEqual((done.returncode, done.stdout), (0, 'started\n'))
            self.assertLess(seconds, 2)
            time.sleep(3)
            self.assertTrue(alive.exists(), 'the wrapper killed the hook\'s background worker')

    def test_the_hooks_own_timeout_applies_and_kills_the_overrun(self):
        with tempfile.TemporaryDirectory() as temporary:
            audit, late = Path(temporary) / 'audit.jsonl', Path(temporary) / 'late'
            done, seconds = wrap(f'sleep 3; touch {late}', audit, 1)
            self.assertEqual(done.returncode, 124)
            self.assertLess(seconds, 3)
            time.sleep(3)
            self.assertFalse(late.exists())
            self.assertIn('1 s timeout', json.loads(audit.read_text())['error'])


if __name__ == '__main__':
    unittest.main()
