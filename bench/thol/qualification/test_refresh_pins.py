import unittest

from refresh_pins import refresh, relock

LOCK = {'name': 'tool', 'repo': 'o/tool', 'tag': 'v1.0.0', 'assets': [
    {'name': 'tool-1.0.0-linux.tar.gz', 'url': 'old', 'digest': 'sha256:old', 'size': 1}]}


def release(tag, digest='sha256:new'):
    return {'assets': [{'name': f'tool-{tag.lstrip("v")}-linux.tar.gz', 'browser_download_url': 'new-url',
                        'digest': digest, 'size': 2}]}


class RefreshPinsTests(unittest.TestCase):
    def test_assets_are_relocked_with_their_published_digests(self):
        fetch = lambda url: release('v1.1.0') if url.endswith('/tags/v1.1.0') else (_ for _ in ()).throw(OSError(url))
        lock = relock(LOCK, '1.1.0', fetch)  # a registry version finds its "v" tag
        self.assertEqual(lock['tag'], 'v1.1.0')
        self.assertEqual(lock['assets'], [{'name': 'tool-1.1.0-linux.tar.gz', 'url': 'new-url', 'digest': 'sha256:new', 'size': 2}])

    def test_an_asset_without_a_published_digest_is_refused(self):
        with self.assertRaises(ValueError):
            relock(LOCK, 'v1.1.0', lambda url: release('v1.1.0', digest=None))

    def test_a_product_that_cannot_be_relocked_keeps_every_old_pin(self):
        matrix = {'entries': [{'name': 'tool', 'release': 'v1.0.0', 'latestObserved': 'v1.0.0',
                               'versionSource': 'https://github.com/o/tool/releases/latest'}]}
        locks = {'native-assets.json': [dict(LOCK)]}
        dockerfile = 'RUN install tool@1.0.0'
        rows = [{'name': 'tool', 'drifted': True, 'current': 'v1.1.0'}]
        changes, docker = refresh(rows, matrix, locks, dockerfile, fetch=lambda url: release('v1.1.0', digest=None), now='t')
        self.assertIn('error', changes[0])
        self.assertEqual(matrix['entries'][0]['release'], 'v1.0.0')
        self.assertEqual(locks['native-assets.json'][0]['tag'], 'v1.0.0')
        self.assertEqual(docker, dockerfile)

    def test_a_refreshed_product_moves_its_matrix_lock_and_dockerfile_pin_together(self):
        matrix = {'entries': [{'name': 'tool', 'release': 'v1.0.0', 'latestObserved': 'v1.0.0', 'codexQualified': True,
                               'versionSource': 'https://github.com/o/tool/releases/latest'}]}
        locks = {'native-assets.json': [dict(LOCK)]}
        rows = [{'name': 'tool', 'drifted': True, 'current': 'v1.1.0'}, {'name': 'other', 'drifted': False, 'current': 'x'}]
        changes, docker = refresh(rows, matrix, locks, 'RUN install tool@1.0.0\nRUN keep 1.0.0', fetch=lambda url: release('v1.1.0'), now='t')
        entry = matrix['entries'][0]
        self.assertEqual((entry['release'], entry['latestObserved'], entry['checkedAt']), ('v1.1.0', 'v1.1.0', 't'))
        # A refreshed pin is not a qualification: the new version must be qualified again.
        self.assertFalse(entry['codexQualified'])
        self.assertEqual(locks['native-assets.json'][0]['tag'], 'v1.1.0')
        # Only lines naming the product move; an unrelated 1.0.0 stays.
        self.assertEqual(docker, 'RUN install tool@1.1.0\nRUN keep 1.0.0')
        self.assertEqual(len(changes), 1)


if __name__ == '__main__':
    unittest.main()
