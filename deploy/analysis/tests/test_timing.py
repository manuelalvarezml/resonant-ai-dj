from copy import deepcopy
import unittest

from deploy.analysis import queue, timing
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
                    self.assertLess(p["firstTrackSeconds"], p["firstTenSeconds"])
                    self.assertAlmostEqual(p["firstTrackSeconds"] / 60, 8.2, delta=.2)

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
                                                  medianAbsoluteErrorSeconds=30, withinRangePercent=100))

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

    def test_first_track_is_published_not_just_analyzed_and_frozen(self):
        row = job(count=11)
        row["createdAt"] = 100
        timing.summarize([row], dict(state="launching", started=100), 100)
        estimate = row["progress"]["firstTrackSeconds"]
        hashes = [t["sha256"] for t in row["job"]["tracks"]]
        row.update(state="running", completed={hashes[1]: list(STAGES)})
        timing.summarize([row], dict(state="running", heartbeatAt=500), 500)
        self.assertIsNone(row["progress"]["firstTrackSeconds"])
        self.assertNotIn("actual", row)
        row["published"] = [hashes[1]]
        timing.record(row, 600)
        first = dict(at=600, elapsedSeconds=500, retryCount=0)
        self.assertEqual(row["actual"], {"firstTrack": first})
        self.assertEqual(row["progress"]["firstTrackRange"], [0, 0])
        self.assertEqual(row["forecasts"]["firstTrack"]["0"]["errorSeconds"], 500 - estimate)
        row.update(published=hashes[:10], retryCount=2)
        timing.record(row, 1200)
        row.update(published=hashes, state="complete", retryCount=3)
        timing.record(row, 1400)
        self.assertEqual(row["actual"]["firstTrack"], first)
        self.assertEqual(row["actual"]["firstTen"], dict(at=1200, elapsedSeconds=1100, retryCount=2))
        self.assertEqual(row["actual"]["remaining"], dict(at=1400, elapsedSeconds=1300, retryCount=3))

    def test_retries_survive_success_and_ignore_refreshes_and_conflict_sentinel(self):
        row = job(count=1)
        pool = dict(state="running", deadline=20000, leases={})
        for now, error, expected in [(110, "timeout", 0), (140, "transport", 1), (160, None, 2),
                                     (170, "conflict", 2)]:
            _, lease, _, _ = queue.choose(pool, [row], 0, now)
            queue.finish(pool, row, 0, lease["token"], now + 1, error=error)
            timing.summarize([row], pool, now + 2)
            self.assertEqual(row["retryCount"], expected)

    def test_older_publication_is_not_timestamped_retroactively(self):
        row = job(count=2)
        row.update(state="running", progress=dict(ready=1), published=[row["job"]["tracks"][0]["sha256"]])
        timing.record(row, 700)
        self.assertNotIn("firstTrack", row.get("actual", {}))
        self.assertNotIn("retryCount", row)
