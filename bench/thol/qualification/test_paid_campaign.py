import json
from pathlib import Path
import tempfile
import unittest

from docker_stage import execute
from lifecycle import Lifecycle
from paid_campaign import (CREDITS_PER_USD, RESERVATION_CREDITS, block_fits, cap_credits, credits_for, order,
                           segments, spent_before)

RATES = {'uncached': 50, 'cached': 2.5, 'output': 250}


class PaidCampaignTests(unittest.TestCase):
    def test_credits_follow_the_rate_card_and_refuse_bad_usage(self):
        usage = {'input_tokens': 1_000_000, 'cached_input_tokens': 400_000, 'output_tokens': 10_000}
        self.assertAlmostEqual(credits_for(usage, RATES), 30 + 1 + 2.5)
        for bad in [None, {}, dict(usage, cached_input_tokens=2_000_000), dict(usage, output_tokens=-1),
                    dict(usage, input_tokens=1.5)]:
            self.assertIsNone(credits_for(bad, RATES))

    def test_the_reservation_covers_every_measured_610_turn(self):
        # Largest of the 170 Codex turns in campaigns/610-codex-board/review/all-170-runs.csv.
        self.assertGreater(RESERVATION_CREDITS, 2 * 4.98)
        self.assertEqual(100 * CREDITS_PER_USD, 2500)

    def test_order_is_deterministic_and_keeps_whole_paired_blocks(self):
        arms, tasks = ['control', 'candidate', 'rtk'], ['a', 'b', 'c', 'd']
        first = order(arms, tasks, 2, 'seed')
        self.assertEqual(first, order(arms, tasks, 2, 'seed'))
        self.assertNotEqual([r['key'] for r in first], [r['key'] for r in order(arms, tasks, 2, 'other')])
        self.assertEqual(len({r['key'] for r in first}), len(arms) * len(tasks) * 2)
        for start in range(0, len(first), len(arms)):
            block = first[start:start + len(arms)]
            self.assertEqual(sorted(r['arm'] for r in block), sorted(arms))
            self.assertEqual(len({(r['task'], r['rep']) for r in block}), 1)
        self.assertEqual({r['rep'] for r in first[:len(arms) * len(tasks)]}, {1})

    def test_unknown_usage_is_charged_its_reservation_and_interrupted_segments_block(self):
        with tempfile.TemporaryDirectory() as temporary:
            output = Path(temporary)
            ledger = Lifecycle(output / 'segment-1', 100)
            ledger.begin('a__t__r1:turn', 'agent', RESERVATION_CREDITS)
            ledger.finish(3.5)
            ledger.begin('b__t__r1:turn', 'agent', RESERVATION_CREDITS)
            ledger.finish(None)
            Lifecycle(output / 'rehearsal-1', 0).begin('c__t__r1:turn', 'agent', 0)
            spent, attempted = spent_before(output)
            self.assertEqual(spent, 3.5 + RESERVATION_CREDITS)
            self.assertEqual(attempted, {'a__t__r1', 'b__t__r1'})
            (output / 'rehearsal-rows.jsonl').write_text('')
            (output / 'segment-notes.md').write_text('')
            self.assertEqual([p.name for p in segments(output)], ['segment-1'])
            self.assertEqual([p.name for p in segments(output, 'rehearsal')], ['rehearsal-1'])
            Lifecycle(output / 'segment-2', 50).begin('d__t__r1:turn', 'agent', RESERVATION_CREDITS)
            with self.assertRaises(RuntimeError):
                spent_before(output)

    def test_a_reservation_past_the_cap_is_refused_before_dispatch(self):
        with tempfile.TemporaryDirectory() as temporary:
            ledger = Lifecycle(temporary, RESERVATION_CREDITS * 1.5)
            ledger.begin('one', 'agent', RESERVATION_CREDITS)
            ledger.finish(RESERVATION_CREDITS)
            with self.assertRaises(RuntimeError):
                ledger.begin('two', 'agent', RESERVATION_CREDITS)
            self.assertEqual(ledger.state, 'stopped')

    def test_the_cap_is_the_plans_and_a_run_cannot_raise_it(self):
        frozen = {'budgetUSD': 100, 'creditsPerUSD': CREDITS_PER_USD}
        self.assertEqual(cap_credits(frozen), 2500)
        self.assertEqual(cap_credits(frozen, 100), 2500)
        for other in [300, 99.5]:
            with self.assertRaises(ValueError):
                cap_credits(frozen, other)

    def test_a_block_starts_only_when_every_remaining_arm_can_be_reserved(self):
        arms = ['control', 'candidate', 'rtk']
        todo = order(arms, ['a', 'b'], 1, 'seed')
        with tempfile.TemporaryDirectory() as temporary:
            ledger = Lifecycle(temporary, RESERVATION_CREDITS * 3.5)
            self.assertTrue(block_fits(todo, 0, ledger))
            for row in todo[:3]:
                ledger.begin(row['key'], 'agent', RESERVATION_CREDITS)
                ledger.finish(RESERVATION_CREDITS / 4)
            # 0.75 reservations spent: the next three-arm block needs 3 more, and 3.75 > 3.5.
            self.assertFalse(block_fits(todo, 3, ledger))
            # Mid-block rows are never cut off here; the ledger's own per-turn check governs them.
            self.assertTrue(block_fits(todo, 4, ledger))
            # A resumed segment needs only the block's remaining arms.
            self.assertTrue(block_fits(todo[4:], 0, ledger))

    def test_network_rules_hold_before_dispatch(self):
        with tempfile.TemporaryDirectory() as temporary:
            ledger = Lifecycle(Path(temporary) / 'ledger', 10)
            for command, kw in [
                (['docker', 'run', '--network', 'bridge', 'x'], {}),
                (['docker', 'run', '--network', 'none', 'x'], {'network': 'bridge', 'reservation': 1, 'account': len}),
                (['docker', 'run', '--network', 'bridge', 'x'], {'network': 'bridge'}),
                (['docker', 'run', '--network', 'bridge', 'x'], {'network': 'bridge', 'reservation': 1}),
                (['docker', 'run', '--network', 'host', 'x'], {'network': 'host', 'reservation': 1, 'account': len}),
            ]:
                with self.assertRaises(ValueError):
                    execute(ledger, temporary, 'k', 'agent', command, **kw)
            self.assertEqual(ledger.attempts, [])
            self.assertEqual(json.loads((Path(temporary) / 'ledger/lifecycle.json').read_text())['state'], 'ready')


if __name__ == '__main__':
    unittest.main()
