from copy import deepcopy
import unittest
from unittest.mock import Mock
from deploy.analysis import controller as c
from deploy.analysis import queue
from deploy.analysis.stack import template
from test_queue import job


def funding():
    return dict(enabled=True, dispatch=True, remainingMicros=30_000_000, heldMicros=1_000_000,
                expiry=40000, trialOnly=True, verifiedAt=100, trialCreditsMicros=30_000_000)


class Controller(unittest.TestCase):
    def test_fails_closed(self):
        row = job()
        for fields in (dict(enabled=False), dict(remainingMicros=30_000_001), dict(trialOnly=False),
                       dict(trialCreditsMicros=1), dict(expiry=200), dict(verifiedAt=-90000)):
            self.assertIsNone(c.reserve({}, [row], dict(funding(), **fields), 110))
        self.assertIsNone(c.reserve({"state": "deleting"}, [row], funding(), 110))

    def test_native_deadline_and_tiny_upload(self):
        row = job(count=1)
        row["reservedMicros"] = 150000
        p, rows, delta = c.reserve({}, [row], funding(), 110)
        self.assertGreater(p["deadline"], 110 + c.DRAIN + 240)
        self.assertLessEqual(delta + funding()["heldMicros"], funding()["remainingMicros"])
        self.assertEqual(p["held"], 150000 + delta)
        self.assertTrue(c.should_stop(p, 111, False, True))
        self.assertTrue(c.should_stop(p, 720, True, True))
        self.assertTrue(c.should_stop(p, p["deadline"], True, True))
        self.assertIsNone(c.reserve(p, [row], funding(), 110))

    def test_one_create_then_active_then_delete_then_settle(self):
        row = job()
        db, cloud, state = Mock(), Mock(), {}
        control = funding()

        def commit(*rows, extra=()):
            if extra:
                values = extra[0]["Update"]["ExpressionAttributeValues"]
                control["heldMicros"] += values[":hold"]
                control["remainingMicros"] += values[":charge"]
            state.update(deepcopy(rows[0]))
            state["revision"] = state.get("revision", 0) + 1
        db.get.side_effect = lambda key: deepcopy(state if key == queue.POOL else control)
        db.jobs.return_value = [row]
        db.encode.side_effect = lambda v: v
        db.commit.side_effect = commit
        cloud.resources.return_value = None, None
        self.assertEqual(c.tick(db, cloud, 110), "launching")
        self.assertEqual(c.tick(db, cloud, 115), "launching")
        cloud.start.assert_called_once()
        cloud.resources.return_value = {"id": 1}, {"disk": 2}
        self.assertEqual(c.tick(db, cloud, 180), "running")
        db.jobs.return_value = []
        self.assertEqual(c.tick(db, cloud, 230), "deleting")
        # A new upload must survive shutdown and wait for both deletion receipts.
        db.jobs.return_value = [job()]
        self.assertEqual(c.tick(db, cloud, 300), "deleting")
        cloud.delete.assert_called_once()
        self.assertEqual(control["remainingMicros"], 30_000_000)
        cloud.resources.return_value = None, None
        self.assertEqual(c.tick(db, cloud, 340), "idle")
        self.assertLess(control["remainingMicros"], 30_000_000)
        self.assertEqual(control["heldMicros"], 0)

    def test_no_compute_or_unscoped_worker_permission_in_template(self):
        infra = template()
        self.assertEqual(infra["Parameters"]["Watchdog"]["Default"], "DISABLED")
        role = infra["Resources"]["WorkerRole"]["Properties"]["Policies"][0]["PolicyDocument"]
        self.assertEqual(role["Statement"][0]["Action"], ["lambda:InvokeFunction"])
