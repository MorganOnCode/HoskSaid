"""Offline regression checks against the installed MiniLM environment."""
import unittest
from unittest.mock import patch
import semantic as search


class RankingTest(unittest.TestCase):
    def test_best_per_recording_no_invented_times(self):
        matrix = search.np.array([[.50], [.90], [.80], [.39]])
        rows = [('first', None, 'weak'), ('first', None, 'strong'),
                ('second', 0, 'start'), ('third', 7, 'irrelevant')]
        search.rank.cache_clear()
        self.addCleanup(search.rank.cache_clear)
        with patch.object(search, 'vectors', matrix), patch.object(search, 'passages', rows), \
                patch.object(search, 'embed', return_value=search.np.array([[1.0]])):
            self.assertEqual(search.rank('test'), [
                dict(id='first', sec=None, excerpt='strong'),
                dict(id='second', sec=0, excerpt='start')])
            self.assertEqual(search.rank('  '), [])


if __name__ == '__main__':
    unittest.main()
