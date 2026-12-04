import unittest

from version_drift import drift, latest_from


def fake(responses):
    def fetch(url):
        if url not in responses:
            raise OSError('unexpected ' + url)
        return responses[url]
    return fetch


class VersionDriftTests(unittest.TestCase):
    def test_each_source_kind_reports_what_it_publishes_now(self):
        fetch = fake({
            'https://api.github.com/repos/o/a/releases/latest': {'tag_name': 'v2.0.0'},
            'https://api.github.com/repos/o/t/releases?per_page=100': [
                {'tag_name': 'catalog-types-v0.3.0'}, {'tag_name': 'tokf-v0.2.60', 'prerelease': True},
                {'tag_name': 'tokf-v0.2.55'}],
            'https://api.github.com/repos/o/h/commits?per_page=1': [{'sha': 'abc123'}],
            'https://registry.npmjs.org/p/latest': {'version': '1.2.3'},
            'https://pypi.org/pypi/q/json': {'info': {'version': '4.5.6'}},
        })
        self.assertEqual(latest_from('https://github.com/o/a/releases/latest', fetch), 'v2.0.0')
        # A release series is followed by its own prefix, skipping prereleases and other series.
        self.assertEqual(latest_from('https://github.com/o/t/releases/tag/tokf-v0.2.54', fetch), 'tokf-v0.2.55')
        self.assertEqual(latest_from('https://api.github.com/repos/o/h/commits?per_page=1', fetch), 'abc123')
        self.assertEqual(latest_from('https://registry.npmjs.org/p/latest', fetch), '1.2.3')
        self.assertEqual(latest_from('https://pypi.org/pypi/q/json', fetch), '4.5.6')
        with self.assertRaises(ValueError):
            latest_from('https://example.com/elsewhere', fetch)

    def test_only_candidates_are_checked_and_labels_compare_by_version(self):
        matrix = {'entries': [
            {'name': 'same', 'release': 'catalog-types-v0.2.54', 'versionSource': 'https://github.com/o/s/releases/latest'},
            {'name': 'moved', 'latestPackage': '1.0.0', 'versionSource': 'https://registry.npmjs.org/m/latest'},
            {'name': 'pinned', 'head': 'aaa', 'pin': 'main', 'versionSource': 'https://api.github.com/repos/o/p/commits?per_page=1'},
            {'name': 'gone', 'release': 'v1', 'versionSource': 'https://github.com/o/g/releases/latest'},
            {'name': 'excluded', 'release': 'v1', 'versionSource': 'https://github.com/o/x/releases/latest'},
        ]}
        decisions = {'entries': {
            'same': {'decision': 'codex-candidate'}, 'moved': {'decision': 'codex-mcp-candidate'},
            'pinned': {'decision': 'blocked'}, 'gone': {'decision': 'codex-candidate'},
            'excluded': {'decision': 'excluded'}}}
        fetch = fake({
            'https://api.github.com/repos/o/s/releases/latest': {'tag_name': 'tokf-v0.2.54'},
            'https://registry.npmjs.org/m/latest': {'version': '1.1.0'},
            'https://api.github.com/repos/o/p/commits?per_page=1': [{'sha': 'bbb'}],
        })
        rows = {row['name']: row for row in drift(matrix, decisions, fetch)}
        self.assertNotIn('excluded', rows)
        self.assertFalse(rows['same']['drifted'])
        self.assertTrue(rows['moved']['drifted'])
        self.assertTrue(rows['pinned']['drifted'])
        # An unreachable source is reported for that product, not raised for the whole field.
        self.assertFalse(rows['gone']['drifted'])
        self.assertIn('OSError', rows['gone']['error'])


if __name__ == '__main__':
    unittest.main()
