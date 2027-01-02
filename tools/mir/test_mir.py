"""Small unit checks independent of private catalogs."""
import unittest

import numpy as np

from proxies import auc, metrics
from rank import (EXTRA, SETS, bank_scores, choose, combine, mask_name, midrank,
                  sparse, top)


class OfflineTests(unittest.TestCase):
    def test_filtered_profiles(self):
        profiles = np.array([[5., 4., 3., 1., 0.]])
        np.testing.assert_allclose(sparse(profiles, 2), [[2.4, 1.4, 0, 0, 0]])
        np.testing.assert_allclose(sparse(profiles + 4, 2), sparse(profiles, 2))

    def test_unrelated_strength(self):
        scores = bank_scores(np.array([[10.,0.],[0.,1.]]), np.eye(2), np.array([0,1]), 1)
        self.assertEqual(scores[0], 0.)
        self.assertGreater(scores[1], 0.)

    def test_ties(self):
        np.testing.assert_allclose(midrank(np.array([2.,2.,1.,3.])), [.5,.5,.125,.875])
        self.assertEqual(top([.5,.5], ["z","a"]), [1,0])

    def test_fusion(self):
        cols = {"genre:pop":np.array([.8]), "energy:low":np.array([.3])}
        np.testing.assert_allclose(combine(cols, EXTRA, .7), [.7*(.65*.8+.35*.3)+.3*.7])
        np.testing.assert_allclose(combine(cols, (), .7), [.7*.8+.3*.7])
        np.testing.assert_allclose(combine(cols, (), .7, False), .7)

    def test_coverage_screen_requires_both_libraries(self):
        dev = {lib: {mask_name(s): dict(shared=10 if EXTRA[i] in s else 8) for s in SETS}
               for i, lib in enumerate(["x","y"])}
        result = choose(dev, dict.fromkeys(EXTRA, 1))
        self.assertEqual(result["budget"]["variant"], mask_name(EXTRA[:2]))

    def test_exclude_same_artist_and_missing_positives(self):
        result = metrics(list(range(12)), ["a","a","b"] + ["c"]*9,
                         ["g"]*3 + ["other"]*9, np.ones((12,12)))
        self.assertEqual(result["seeds"], 3)
        self.assertAlmostEqual(result["p10"], (.1+2/11)/2)
        self.assertEqual(auc([1,1],[True,False]), .5)


if __name__ == "__main__":
    unittest.main()
