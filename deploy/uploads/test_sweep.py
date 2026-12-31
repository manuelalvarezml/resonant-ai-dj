"""Offline upload lifecycle checks using version-aware in-memory stores."""
import contextlib
from io import StringIO
import json
from pathlib import Path
import unittest
from uuid import uuid4

from sweep import PENDING, Sweep, key, n


BUCKET = "resonant-uploads-test"
NOW = 2000000000


class Conflict(Exception):
    def __init__(self, name):
        self.response = {"Error": {"Code": name}}


class Memory:
    def __init__(self):
        self.rows, self.versions, self.uploads, self.markers = {}, set(), set(), set()
        self.cancel_tx = None
        self.fail_delete = False
        self.tx_count = 0

    @staticmethod
    def ident(row):
        return row["pk"]["S"], row["sk"]["S"]

    def put(self, pk, sk="META", **fields):
        item = {**key(pk, sk), **fields}
        self.rows[self.ident(item)] = item
        return item

    def query(self, **request):
        assert request["ConsistentRead"] and request["ExpressionAttributeValues"][":pk"]["S"] == PENDING
        rows = sorted([row for row in self.rows.values() if row["pk"]["S"] == PENDING], key=self.ident)
        if "ExclusiveStartKey" in request:
            rows = [row for row in rows if self.ident(row) > self.ident(request["ExclusiveStartKey"])]
        return {"Items": rows[:1], "LastEvaluatedKey": key(*self.ident(rows[0])) if len(rows) > 1 else None}

    def get_item(self, Key, ConsistentRead, TableName):
        assert ConsistentRead
        return {"Item": self.rows.get(self.ident(Key))}

    def transact_write_items(self, TransactItems):
        self.tx_count += 1
        update = TransactItems[0]["Update"]
        draft = self.rows[self.ident(update["Key"])]
        values = update["ExpressionAttributeValues"]
        assert values[":revision"] == draft["revision"] and values[":reserved"] == draft["reservedMicros"]
        assert all(word in update["ConditionExpression"] for word in ("#owner", "#state", "#expires", "revision"))
        closure = TransactItems[1]["Put"]
        assert closure["ConditionExpression"] == "attribute_not_exists(pk)"
        if self.cancel_tx:
            self.cancel_tx()
            raise Conflict("TransactionCanceledException")
        if len(TransactItems) == 3:
            release = TransactItems[2]["Update"]
            held = self.rows[self.ident(release["Key"])]["heldMicros"]
            assert release["ConditionExpression"] == "heldMicros >= :amount"
            held["N"] = str(int(held["N"]) + int(release["ExpressionAttributeValues"][":minus"]["N"]))
        draft.update(state={"S": "cancelled"}, reservedMicros=n(0))
        self.rows[self.ident(closure["Item"])] = closure["Item"]

    def update_item(self, Key, ExpressionAttributeValues, **kwargs):
        row = self.rows[self.ident(Key)]
        if ":next" in ExpressionAttributeValues:
            row.update(sweepStarted=ExpressionAttributeValues[":start"], nextSweepAt=ExpressionAttributeValues[":next"])
            return
        assert "#id = :id" in kwargs["ConditionExpression"]
        if row["id"] != ExpressionAttributeValues[":id"] or "files" not in row:
            raise Conflict("ConditionalCheckFailedException")
        row.pop("files")
        row.pop("entries")

    def delete_item(self, Key, **kwargs):
        pk, sk = self.ident(Key)
        assert pk == PENDING or pk.startswith("PREP#")
        if pk == PENDING:
            assert self.rows[pk, sk]["sweepStarted"] == kwargs["ExpressionAttributeValues"][":start"]
        self.rows.pop((pk, sk), None)

    def get_paginator(self, operation):
        class Pages:
            def paginate(_, Bucket, Prefix):
                assert Bucket == BUCKET
                if operation == "list_multipart_uploads":
                    for k, v in list(self.uploads):
                        if k.startswith(Prefix):
                            yield {"Uploads": [{"Key": k, "UploadId": v}]}
                    return
                assert operation == "list_object_versions"
                for label, source in (("Versions", self.versions), ("DeleteMarkers", self.markers)):
                    for k, v in list(source):
                        if k.startswith(Prefix):
                            yield {label: [{"Key": k, "VersionId": v}]}
        return Pages()

    def abort_multipart_upload(self, Bucket, Key, UploadId):
        assert Bucket == BUCKET
        self.uploads.discard((Key, UploadId))

    def delete_objects(self, Bucket, Delete):
        assert Bucket == BUCKET and Delete["Quiet"]
        if self.fail_delete:
            return {"Errors": [{"Code": "AccessDenied"}]}
        for row in Delete["Objects"]:
            for source in (self.versions, self.markers):
                source.discard((row["Key"], row["VersionId"]))
        return {}


class UploadCleanupTests(unittest.TestCase):
    def setUp(self):
        self.mem = Memory()
        self.sweep = Sweep(self.mem, self.mem, "test", BUCKET, NOW)
        owner, uid = str(uuid4()), str(uuid4())
        self.suffix = owner + "#" + uid
        self.closed = "COLLECTION#" + self.suffix
        self.pending = self.mem.put(PENDING, self.suffix, expires=n(NOW))
        self.draft = self.mem.put("UPLOAD#" + owner, owner={"S": owner}, id={"S": uid},
                                  state={"S": "uploading"}, revision=n(3), expires=n(NOW),
                                  files={"L": []}, entries={"M": {}}, reservedMicros=n(50))
        self.control = self.mem.put("UPLOAD#CONTROL", heldMicros=n(80), enabled={"BOOL": False})
        self.stage = f"staging/{owner}/{uid}/" + "a" * 64 + "/source"
        self.accepted = f"accepted/{owner}/{uid}/"
        self.audio = self.accepted + "a" * 64 + ".mp3"
        self.manifest = self.accepted + "manifests/" + "b" * 64 + ".json"
        self.prep = "PREP#" + self.suffix + "#" + "a" * 64
        self.mem.put(self.prep, status={"S": "preparing"})
        self.mem.versions.update([(self.stage, "upload"), (self.audio, "working"), (self.audio, "orphan"),
                                  (self.manifest, "manifest"), ("accepted/other/other/track.mp3", "other")])
        self.mem.markers.add((self.audio, "marker"))
        self.mem.uploads.add((self.stage, "part"))

    def accept(self):
        self.draft["state"] = {"S": "accepted"}
        keep = [(self.audio, "working"), (self.manifest, "manifest"), (self.audio, "working")]
        self.mem.put(self.closed, state={"S": "accepted"},
                     keep={"L": [{"L": [{"S": k}, {"S": v}]} for k, v in keep]})

    def test_expiry_during_pause_releases_reservation_once_and_rechecks_late_arrivals(self):
        self.assertEqual(self.sweep.process(self.pending), "cancelled")
        self.assertEqual(self.control["heldMicros"], n(30))
        self.assertNotIn("files", self.draft)
        self.assertNotIn((self.prep, "META"), self.mem.rows)
        self.assertEqual(len(self.mem.versions), 1)
        self.assertFalse(self.mem.markers or self.mem.uploads)
        self.assertEqual(self.sweep.process(self.pending), "waiting")
        self.mem.versions.add((self.audio, "late"))
        self.mem.uploads.add((self.stage, "late"))
        self.sweep.now += 91 * 60
        self.sweep.process(self.pending)
        self.assertEqual(self.mem.tx_count, 1)
        self.assertEqual(len(self.mem.versions), 1)
        self.assertFalse(self.mem.uploads)
        self.assertNotIn((PENDING, self.suffix), self.mem.rows)

    def test_accept_wins_race_preserving_only_manifest_and_exact_retained_versions(self):
        self.mem.cancel_tx = self.accept
        self.assertEqual(self.sweep.process(self.pending), "accepted")
        self.assertEqual(self.control["heldMicros"], n(80))
        self.assertEqual(self.mem.versions, {(self.audio, "working"), (self.manifest, "manifest"),
                                             ("accepted/other/other/track.mp3", "other")})

    def test_cancelled_record_does_not_change_newer_draft_or_release_twice(self):
        self.mem.put(self.closed, state={"S": "cancelled"})
        self.draft["id"] = {"S": str(uuid4())}
        self.sweep.process(self.pending)
        self.assertIn("files", self.draft)
        self.assertEqual(self.control["heldMicros"], n(80))
        self.assertEqual(self.mem.tx_count, 0)

    def test_missing_or_ambiguous_guards_never_trigger_deletions(self):
        before = self.mem.versions.copy()
        self.pending["expires"] = n(NOW + 100)
        self.assertEqual(self.sweep.process(self.pending), "open")
        self.pending["expires"] = n(NOW)
        self.mem.cancel_tx = lambda: None
        with self.assertRaises(RuntimeError):
            self.sweep.process(self.pending)
        self.mem.put(self.closed, state={"S": "accepted"}, keep={"L": []})
        with self.assertRaises(ValueError):
            self.sweep.process(self.pending)
        self.assertEqual(before, self.mem.versions)
        self.assertTrue(self.mem.uploads)

    def test_large_results_are_paginated_and_partial_failures_do_not_discard_work(self):
        self.accept()
        self.mem.fail_delete = True
        context = type("Context", (), {"get_remaining_time_in_millis": lambda self: 60000})()
        with contextlib.redirect_stdout(StringIO()), self.assertRaises(RuntimeError):
            self.sweep.run(context)
        self.assertNotIn("sweepStarted", self.pending)
        self.mem.fail_delete = False
        self.mem.put(PENDING, str(uuid4()) + "#" + str(uuid4()), expires=n(NOW + 1000))
        with contextlib.redirect_stdout(StringIO()):
            counts = self.sweep.run(context)
        self.assertEqual(counts, {"open": 1, "accepted": 1, "failed": 0})

    def test_grants_distinguish_api_from_cleanup(self):
        resources = json.loads(Path(__file__).with_name("cleanup.json").read_text())["Resources"]
        api = json.dumps(resources["UploadApiGrants"])
        worker = json.dumps(resources["Role"])
        self.assertNotIn("Delete", api)
        self.assertIn("lambda:InvokeFunction", api)
        self.assertIn("/catalogs/*/display/*.json", api)
        self.assertIn("/library/releases/*/page-*.json", api)
        self.assertIn("s3:DeleteObjectVersion", worker)
        self.assertNotIn('"s3:DeleteObject"', worker)
        self.assertNotIn("s3:GetObject", worker)
        self.assertNotIn("MediaBucket", worker)
        self.assertIn("ENABLED", str(resources["Schedule"]))


if __name__ == "__main__":
    unittest.main()
