from copy import deepcopy
import io
import json
import os
from pathlib import Path
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import Mock, patch
from uuid import uuid4

from deploy.analysis import artifacts as a
from deploy.analysis import publish as p
from deploy.analysis.broker import ref_key
from deploy.serverless.runtime.catalogs import Policy, personal_engine
from deploy.serverless.runtime.personal_planner import PersonalPlanner
from test_queue import job


class Objects:
    def __init__(self):
        self.data = {}

    def get_object(self, Bucket, Key, VersionId=None):
        if VersionId not in ("v", None):
            raise ValueError("Incorrect version")
        raw = self.data[Key]
        return dict(Body=io.BytesIO(raw), VersionId="v", ContentLength=len(raw))

    def put_object(self, Bucket, Key, Body, IfNoneMatch, **kwargs):
        if IfNoneMatch != "*" or Key in self.data:
            raise ValueError("Attempted overwrite")
        self.data[Key] = Body


class Published(unittest.TestCase):
    def test_paused_publication_does_not_read_queue_or_objects(self):
        with patch.dict("sys.modules", boto3=Mock()), patch.dict(os.environ, STATE_TABLE="state"), \
                patch.object(p.queue, "Ledger") as factory:
            ledger = factory.return_value
            for control in ({}, {"publish": False}, {"publish": "true"}):
                ledger.get.return_value = control
                self.assertEqual(p.handler({}, None), {"published": 0, "paused": True})
            ledger.jobs.assert_not_called()

    def test_partial_coverage_and_stable_history(self):
        r = job(count=2)
        owner, upload = r["job"]["owner"], r["job"]["uploadId"]
        first, second = [t["sha256"] for t in r["job"]["tracks"]]
        library = dict(owner=owner, imports=[dict(id=upload)], engineReleaseId="a" * 64)
        r.update(completed={first: list(a.STAGES)}, state="running", reservedMicros=730000)
        db = Mock()
        with self.assertRaises(a.Conflict):
            p.advance(db, r, library, [second], "b" * 64, 1)
        db.commit.assert_not_called()
        p.advance(db, r, library, [first], "b" * 64, 2)
        ops = db.commit.call_args.kwargs["extra"]
        self.assertIn("#publish", ops[0]["ConditionCheck"]["ConditionExpression"])
        self.assertEqual(library["engineHistory"], ["a" * 64])
        self.assertEqual(r["progress"]["ready"], 1)
        self.assertEqual(r["state"], "running")
        r["completed"][second] = list(a.STAGES)
        p.advance(db, r, library, [second], "c" * 64, 3)
        ops = db.commit.call_args.kwargs["extra"]
        self.assertEqual(len(ops), 2)
        self.assertIn("#publish", ops[0]["Update"]["ConditionExpression"])
        self.assertEqual(r["state"], "complete")
        self.assertEqual(r["progress"]["ready"], 2)
        self.assertEqual(library["engineHistory"], ["a" * 64, "b" * 64])

    @unittest.skipUnless(os.getenv("RESONANT_DEFAULT_EVIDENCE"), "private saved analysis")
    def test_verified_offline_publish_and_owner_binding(self):
        # A synthetic tenant using only the reviewed CC0 evidence, no new calls.
        path = Path(os.environ["RESONANT_DEFAULT_EVIDENCE"]) / "migration"
        m = json.loads((path / "r04/accepted/complete.json").read_bytes())
        tracks = [t for t in m["tracks"] if all(s["origin"] == "gcp" for s in t["stages"].values())][:2]
        first, second = [t["sha256"] for t in tracks]
        row = job(count=2)
        row.update(completed={}, state="running", reservedMicros=730000)
        owner, upload = row["job"]["owner"], row["job"]["uploadId"]
        records = {}
        library = dict(owner=owner, imports=[dict(id=upload)], tracks=[])
        store = Objects()
        for t, source in zip(tracks, row["job"]["tracks"]):
            h = t["sha256"]
            source.update(sha256=h, durationMs=round(t["duration_s"] * 1000),
                          sourceKey=f"accepted/{owner}/{upload}/{h}.mp3")
            library["tracks"].append(dict(source, id=h, playableSha256=h, status="analyzing",
                                          metadata=dict(title=t["title"], artist=t["artist"])))
            features = json.loads((path / "snapshot/features" / f"{h}.json").read_bytes())
            algorithms = {r["algorithm_id"]: r for r in features["algorithms"]}
            for stage, entry in t["stages"].items():
                task = a.task(owner, h, stage)
                if stage == "allin1":
                    raw = json.loads((path / "snapshot/sections" / f"{h}.json").read_bytes())
                else:
                    raw = dict(source_sha256=h, config=m["configs"][entry["config"]],
                               checkpoint_digest="d" * 64, result=algorithms[stage])
                result = a.encode(dict(schema="resonant/analysis-result/1", task=task, status=entry["status"],
                                       evidence=raw, evidenceSha256=a.sha(a.encode(raw)), startedAt=1,
                                       finishedAt=2, metrics=dict(wallMs=1000, peakRssBytes=100)))
                store.data[a.key(task)] = result
                records[ref_key(task)] = dict(key=a.key(task), sha256=a.sha(result),
                                              versionId="v", bytes=len(result))
        records[("LIBRARY#" + owner, "META")] = library
        records[(row["pk"], "META")] = row
        db = Mock()
        db.get.side_effect = lambda pk, sk="META": records[(pk, sk)]
        row["completed"][first] = list(a.STAGES)
        self.assertEqual(p.publish(db, store, "state", row, 4), 1)
        old = library["engineReleaseId"]
        self.assertEqual(row["progress"]["ready"], 1)
        self.assertEqual(library["tracks"][1]["status"], "analyzing")
        row["completed"][second] = list(a.STAGES)
        self.assertEqual(p.publish(db, store, "state", row, 5), 1)
        version = library["engineReleaseId"]
        self.assertEqual(library["engineHistory"], [old])
        self.assertEqual(row["state"], "complete")
        with tempfile.TemporaryDirectory() as cache:
            with self.assertRaises(ValueError):
                personal_engine(store, "state", version, str(uuid4()), "dj", cache)
            _, dj = personal_engine(store, "state", version, owner, "dj", cache)
            self.assertEqual(set(dj), {first, second})
            self.assertEqual(dj[first]["version_id"], "v")
            self.assertEqual(set(personal_engine(store, "state", old, owner, "dj", cache)[1]), {first})
            policy = Policy("p" * 64, "d" * 64, str(uuid4()))
            job_row = dict(owner=owner, releaseId=version, libraryId="personal")
            self.assertEqual(policy.bind(job_row), "uploaded")
            planner = PersonalPlanner(SimpleNamespace(client=store, bucket="state"),
                                      job_row, policy, SimpleNamespace(planner_settings=None), cache)
            catalog, _ = planner.select([dict(id=first, sha256=first)], "quality")
            self.assertEqual(len(catalog.tracks), 1)
            self.assertIn("openmic:piano", catalog.tracks[0].preference_scores)
