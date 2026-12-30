from collections import Counter
import unittest
from uuid import uuid4

from deploy.analysis import queue as q
from deploy.analysis.artifacts import Conflict


def job(owner=None, count=8):
    owner, upload = owner or str(uuid4()), str(uuid4())
    tracks = []
    for n in range(count):
        h = f"{n:064x}"
        tracks.append(dict(sha256=h, durationMs=240000, bytes=1000, versionId="v",
                           sourceKey=f"accepted/{owner}/{upload}/{h}.mp3"))
    return dict(pk=f"ANALYSIS#{owner}#{upload}", sk="META", state="queued", reservedMicros=1000000,
                job=dict(schema="resonant/analysis-job/1", owner=owner, uploadId=upload, generation=1,
                         tracks=tracks))


def pool():
    return dict(state="running", deadline=20000, leases={})


class Queue(unittest.TestCase):
    def test_fair_across_accounts_and_multiple_collections(self):
        p = pool()
        a, b = job(), job()
        jobs = [a, b, job(a["job"]["owner"]), job(a["job"]["owner"])]
        for i in range(4):
            self.assertTrue(q.choose(p, jobs, i, 1))
        self.assertEqual(sorted(Counter(l["owner"] for l in p["leases"].values()).values()), [2, 2])
        self.assertIsNone(q.choose(p, jobs, 0, 2))
        with self.assertRaises(Conflict):
            q.choose(p, jobs, 4, 2)

    def test_rotation_and_lone_account(self):
        for count in (1, 6):
            p, jobs = pool(), [job() for _ in range(count)]
            order = [q.choose(p, jobs, i, 1)[:2] for i in range(4)]
            for i in range(2):
                q.finish(p, order[i][0], i, order[i][1]["token"], 10)
                order.append(q.choose(p, jobs, i, 10)[:2])
            self.assertEqual(len({x[1]["owner"] for x in order}), count)

    def test_expired_and_duplicate_completion_fail_closed(self):
        p, j = pool(), job()
        lease = q.choose(p, [j], 0, 1)[1]
        replacement = q.choose(p, [j], 0, 200)[1]
        with self.assertRaises(Conflict):
            q.finish(p, j, 0, lease["token"], 201)
        q.finish(p, j, 0, replacement["token"], 201)
        with self.assertRaises(Conflict):
            q.finish(p, j, 0, replacement["token"], 202)

    def test_twelve_stages_do_not_publish_a_track(self):
        p, j = pool(), job(count=1)
        for n in range(12):
            lease = q.choose(p, [j], 0, n)[1]
            q.finish(p, j, 0, lease["token"], n)
        self.assertEqual((j["state"], j["progress"]["ready"]), ("publishing", 0))
        self.assertIsNone(q.choose(p, [j], 0, 14))

    def test_wrong_owner_source_and_shutdown_guard(self):
        p, j = pool(), job()
        j["job"]["tracks"][0]["sourceKey"] = "accepted/other/audio.mp3"
        with self.assertRaises(Conflict):
            q.choose(p, [j], 0, 1)
        self.assertIsNone(q.choose(p, [job()], 0, p["deadline"] - q.DRAIN))
