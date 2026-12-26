"""Run with the same NumPy environment as scripts/build-mix-peaks.py."""
import importlib.util
from pathlib import Path
import unittest

import numpy as np

spec = importlib.util.spec_from_file_location(
    "build_mix_peaks", Path(__file__).parents[1] / "scripts/build-mix-peaks.py"
)
peaks = importlib.util.module_from_spec(spec)
spec.loader.exec_module(peaks)


class WaveformTests(unittest.TestCase):
    def test_stereo_extrema_and_window_boundary(self):
        pcm = np.zeros((200, 2), dtype=np.float32)
        pcm[99] = [-.9, .9]  # A mono average would lose this attack.
        pcm[100] = [.6, -.3]
        self.assertEqual(list(peaks.summarize(pcm)), [180, 180, 18, 120, 60, 9])

    def test_partial_window_uses_only_real_samples(self):
        pcm = np.full((101, 2), .5, dtype=np.float32)
        pcm[100] = [-.75, -.75]
        self.assertEqual(list(peaks.summarize(pcm)), [100, 0, 100, 0, 150, 150])

    def test_invalid_audio_and_overload(self):
        with self.assertRaises(ValueError):
            peaks.summarize(np.array([[np.nan, .2]]))
        self.assertEqual(list(peaks.summarize(np.array([[2., -2.]]))), [255, 255, 255])


if __name__ == "__main__":
    unittest.main()
