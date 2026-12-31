import json
import os
from pathlib import Path
import unittest
from unittest.mock import patch

from deploy.analysis import artifacts as a
from deploy.analysis import inference


class Store:
    def __init__(self):
        self.records = {}

    def get(self, name):
        return self.records.get(name)

    def create(self, name, raw):
        if name in self.records:
            return False
        self.records[name] = raw, "immutable"
        return True


class Recovery(unittest.TestCase):
    owner = "bdb438dd-4273-4cf8-9c78-1faaf954b747"
    h = "a" * 64

    def test_ten_checkpoints_resume_and_lost_ack(self):
        store, calls = Store(), []
        tasks = [a.task(self.owner, self.h, stage) for stage in a.STAGES]

        def compute():
            calls.append(1)
            return dict(evidence={}, startedAt=1, finishedAt=2, metrics=dict(wallMs=1, peakRssBytes=1))

        with patch.object(a, "validate", return_value="passed"):
            for t in tasks[:10]:
                a.process(t, 1000, store, compute)
            calls.clear()
            for t in tasks:
                a.process(t, 1000, store, compute)
            self.assertEqual(len(calls), 2)
            # Simulate complete loss of the status/index update.
            for t in tasks:
                a.process(t, 1000, store, lambda: self.fail("Repeated completed work"))
            store.records[a.key(tasks[0])] = b"{}", "v2"
            with self.assertRaises(a.Conflict):
                a.process(tasks[0], 1000, store, lambda: self.fail("Corruption is not a cache miss"))

    def test_no_local_execution(self):
        with patch.object(inference.sys, "platform", "darwin"), self.assertRaises(RuntimeError):
            inference.infer({}, {}, None)

    def test_tenant_and_policy_isolation(self):
        t = a.task(self.owner, self.h, "rhythm")
        other = a.task(self.owner.replace("b", "d"), self.h, "rhythm")
        self.assertNotEqual(a.key(t), a.key(other))
        with self.assertRaises(a.Conflict):
            a.key(dict(t, profile="x" * 64))
        with self.assertRaises(a.Conflict):
            a.task(self.owner, self.h, "key")

    @unittest.skipUnless(os.getenv("RESONANT_DEFAULT_EVIDENCE"), "private saved analysis")
    def test_real_quality_pins_without_inference(self):
        path = Path(os.environ["RESONANT_DEFAULT_EVIDENCE"]) / "migration"
        m = json.loads((path / "r04/accepted/complete.json").read_bytes())
        count = 0
        for t in m["tracks"]:
            h = t["sha256"]
            doc = json.loads((path / "snapshot/features" / f"{h}.json").read_bytes())
            by_stage = {r["algorithm_id"]: r for r in doc["algorithms"]}
            for stage, row in t["stages"].items():
                if row["origin"] != "gcp":
                    continue
                if stage == "allin1":
                    result = json.loads((path / "snapshot/sections" / f"{h}.json").read_bytes())
                else:
                    result = dict(source_sha256=h, config=m["configs"][row["config"]],
                                  checkpoint_digest="d" * 64, result=by_stage[stage])
                self.assertEqual(a.validate(a.task(self.owner, h, stage), result,
                                            round(t["duration_s"] * 1000)), row["status"])
                count += 1
        self.assertEqual(count, 748)
