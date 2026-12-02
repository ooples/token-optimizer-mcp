import json
from pathlib import Path
import tempfile
import unittest

from publish import load, load_dispositions

HERE = Path(__file__).parent


class PaidDispositionTests(unittest.TestCase):
    def names(self):
        return {e['name'] for e in load(HERE / 'current-matrix.json')['entries']}

    def test_the_published_file_accounts_for_every_entry(self):
        data = load_dispositions(HERE / 'paid-dispositions.json', self.names())
        self.assertEqual(len(data['entries']), 47)

    def check(self, mutate):
        data = load(HERE / 'paid-dispositions.json')
        mutate(data)
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / 'paid.json'
            path.write_text(json.dumps(data), encoding='utf-8')
            with self.assertRaises(ValueError):
                load_dispositions(path, self.names())

    def test_a_missing_entry_is_refused(self):
        self.check(lambda d: d['entries'].pop('rtk'))

    def test_an_entry_outside_the_field_is_refused(self):
        self.check(lambda d: d['entries'].__setitem__('someone-else', {'decision': 'excluded', 'reason': 'x'}))

    def test_an_unknown_decision_is_refused(self):
        self.check(lambda d: d['entries']['rtk'].__setitem__('decision', 'admitted'))

    def test_a_decision_without_a_reason_is_refused(self):
        self.check(lambda d: d['entries']['rtk'].__setitem__('reason', ' '))


if __name__ == '__main__':
    unittest.main()
