from copy import deepcopy
import unittest

from deploy.analysis import timing
from deploy.analysis.artifacts import PLAYLIST, STAGES
from test_queue import job


class Timings(unittest.TestCase):
    def test_cold_start_reference_sizes(self):
        for sizes, expected in (([10], 21), ([50], 84), ([100], 163), ([100, 100], 326)):
            rows = [job(count=n) for n in sizes]
            timing.summarize(rows, dict(state="launching", started=100), 100)
            for row in rows:
                p = row["progress"]
                self.assertAlmostEqual(p["remainingSeconds"] / 60, expected, delta=1)
                lo, hi = p["remainingRange"]
                self.assertLess(lo, p["remainingSeconds"])
                self.assertGreater(hi, p["remainingSeconds"])
                if len(rows) == 1:
                    self.assertAlmostEqual(p["firstTenSeconds"] / 60, 21, delta=1)

    def test_contention_and_release(self):
        rows = [job(count=100), job(count=10)]
        timing.summarize(rows, dict(state="launching", started=100), 100)
        long, short = [r["progress"]["remainingSeconds"] / 60 for r in rows]
        self.assertAlmostEqual(long, 179, delta=2)
        self.assertAlmostEqual(short, 37, delta=2)

    def test_duration_scope_and_milestone_validation(self):
        r = job(count=50)
        r["createdAt"] = 20
        timing.summarize([r], dict(state="launching", started=20), 20)
        initial = deepcopy(r["forecasts"]["remaining"]["0"])
        r.update(state="running", workerMs=123400, peakRssBytes=125)
        r["completed"] = {t["sha256"]: list(PLAYLIST) for t in r["job"]["tracks"]}
        hot = dict(state="running", heartbeatAt=180)
        timing.summarize([r], hot, 180)
        self.assertLess(r["progress"]["remainingSeconds"], initial["seconds"])
        self.assertEqual(r["forecasts"]["remaining"]["0"], initial)
        self.assertEqual(r["progress"]["workerSeconds"], 123)
        for t in r["job"]["tracks"]:
            t["durationMs"] *= 2
        before = r["progress"]["remainingSeconds"]
        timing.summarize([r], hot, 180)
        self.assertGreater(r["progress"]["remainingSeconds"], before)
        r.update(state="complete", published=list(r["completed"]))
        timing.record(r, 20 + initial["seconds"] + 30)
        self.assertEqual(r["progress"]["remainingSeconds"], 0)
        self.assertEqual(r["forecasts"]["remaining"]["0"]["errorSeconds"], 30)
        self.assertEqual(timing.accuracy([r]), dict(samples=1, late=1, meanAbsoluteErrorSeconds=30,
                                                  withinRangePercent=100))

    def test_first_ten_then_longest_and_delays(self):
        row = job(count=14)
        row["job"]["tracks"][-1]["durationMs"] *= 2
        order = [t["sha256"] for t, _, _ in timing.chains(row)]
        self.assertEqual(order[0], row["job"]["tracks"][0]["sha256"])
        self.assertEqual(order[20], row["job"]["tracks"][-1]["sha256"])
        for reason in ("paused", "offline", "waiting"):
            p = timing.record(row, 100, reason=reason)
            self.assertIsNone(p["firstTenRange"])
            self.assertIsNone(p["remainingSeconds"])
        row["failures"] = {"track": {"key": {"attempts": 1}}}
        timing.summarize([row], dict(state="launching"), 100)
        self.assertIsNone(row["progress"]["remainingRange"])
        self.assertEqual(row["progress"]["delayReason"], "retry")
