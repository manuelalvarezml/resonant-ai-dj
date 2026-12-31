"""No network or AWS credentials. Generate all test audio from a short test tone."""
import base64
import hashlib
from io import BytesIO
import json
from pathlib import Path
import shutil
import subprocess
import tempfile
import unittest
from unittest.mock import patch
from uuid import uuid4
import zipfile

from package import build
from worker import execute, validate


def digest(data):
    return hashlib.sha256(data).hexdigest()


class Context:
    aws_request_id = str(uuid4())

    def get_remaining_time_in_millis(self):
        return 120000


class Conflict(Exception):
    response = {"Error": {"Code": "ConditionalCheckFailedException"}}


class FakeTable:
    def __init__(self, event):
        self.key = {"pk": "PREP#{owner}#{uploadId}#{sha256}".format(**event), "sk": "META"}
        self.row = dict(status="preparing", attempt=event["attempt"])
        self.cancel = self.lost_ack = False

    def get_item(self, *, Key, ConsistentRead):
        assert Key == self.key and ConsistentRead
        return {"Item": self.row}

    def update_item(self, *, Key, UpdateExpression, ConditionExpression,
                    ExpressionAttributeNames, ExpressionAttributeValues):
        values = ExpressionAttributeValues
        assert Key == self.key and "#attempt = :attempt AND #status = :preparing" in ConditionExpression
        if self.row["status"] != "preparing" or self.row["attempt"] != values[":attempt"]:
            raise Conflict
        if ":until" in values:
            if self.row.get("lease"):
                raise Conflict
            self.row["lease"] = values[":lease"]
            return
        assert self.row["lease"] == values[":lease"]
        if self.cancel:
            self.row["status"] = "cancelled"
            raise Conflict
        self.row["status"] = values[":status"]
        self.row[ExpressionAttributeNames["#field"]] = values[":data"]
        if self.lost_ack:
            raise Conflict


class FakeStorage:
    def __init__(self, event, data):
        self.source = "staging/{owner}/{uploadId}/{sha256}/source".format(**event)
        self.objects = {(self.source, "verified-version"): data}
        self.copies = []
        self.corrupt = False
        self.cover_error = ""

    def get_object(self, *, Bucket, Key, VersionId):
        assert Bucket == "private" and VersionId == "verified-version"
        data = self.objects[Key, VersionId]
        return {"Body": BytesIO(data), "VersionId": VersionId, "ContentLength": len(data)}

    def put_object(self, *, Bucket, Key, Body, ContentLength, ChecksumSHA256, **options):
        assert Bucket == "private"
        assert options["ServerSideEncryption"] == "AES256" and options["CacheControl"] == "private,no-store"
        data = Body.read()
        assert len(data) == ContentLength and base64.b64decode(ChecksumSHA256).hex() == digest(data)
        if Key.endswith(".jpg"):
            assert options["ContentType"] == "image/jpeg" and ContentLength <= 65536
            if self.cover_error == "unavailable":
                raise OSError("Storage unavailable")
            if self.cover_error == "checksum":
                ChecksumSHA256 = "wrong"
            version = "art-version"
        else:
            assert Key == self.source[:-6] + "audio.mp3" and options["ContentType"] == "audio/mpeg"
            version = "mp3-version"
        self.objects[Key, version] = data
        return {"VersionId": version, "ChecksumSHA256": ChecksumSHA256}

    def copy_object(self, *, Bucket, Key, CopySource, ChecksumAlgorithm, **options):
        assert Bucket == CopySource["Bucket"] == "private" and ChecksumAlgorithm == "SHA256"
        self.copies.append(CopySource)
        version = "copy-" + str(len(self.copies))
        data = self.objects[CopySource["Key"], CopySource["VersionId"]]
        self.objects[Key, version] = data
        checksum = base64.b64encode(hashlib.sha256(data).digest()).decode()
        return {"VersionId": version, "CopySourceVersionId": CopySource["VersionId"],
                "CopyObjectResult": {"ChecksumSHA256": "wrong" if self.corrupt else checksum}}

    def delete_object(self, *, Bucket, Key, VersionId):
        assert Bucket == "private" and Key != self.source
        del self.objects[Key, VersionId]


def fixture(data=b"invalid audio", name="record.mp3"):
    event = dict(owner=str(uuid4()), uploadId=str(uuid4()), attempt=str(uuid4()),
                 versionId="verified-version", name=name, sha256=digest(data), bytes=len(data))
    table = FakeTable(event)
    storage = FakeStorage(event, data)

    def run():
        return execute(event, Context(), table=table, s3=storage, bucket="private")
    return event, table, storage, run


class RequestTests(unittest.TestCase):
    def test_isolated_deployment_and_reproducible_package(self):
        template = json.loads(Path(__file__).with_name("template.json").read_text())
        resources = template["Resources"]
        self.assertEqual(resources["Prepare"]["Properties"]["Handler"], "worker.handler")
        self.assertNotIn("s3:ListBucket", json.dumps(resources["Role"]))
        self.assertIn("PREP#*", json.dumps(resources["Role"]))
        self.assertIn("/accepted/*/*/artwork/*.jpg", json.dumps(resources["Role"]))
        self.assertEqual(resources["AsyncPolicy"]["Properties"]["MaximumRetryAttempts"], 0)
        with tempfile.TemporaryDirectory() as work:
            dest = Path(work) / "worker.zip"
            self.assertEqual(build(dest), build(Path(work) / "second.zip"))
            with zipfile.ZipFile(dest) as archive:
                self.assertEqual(archive.namelist(), ["worker.py"])

    def test_rejects_invalid_identifiers_and_untrusted_keys(self):
        event, _, _, _ = fixture()
        for change in ({"owner": "someone"}, {"uploadId": "../another"}, {"attempt": ""},
                       {"name": "../bad.wav"}, {"name": "a\\b.mp3"}, {"bytes": 2**30+1},
                       {"bytes": True}, {"bytes": 0}, {"versionId": "null"}, {"sourceKey": "other"},
                       {"sha256": "x" * 64}):
            with self.subTest(change=change), self.assertRaises(ValueError):
                validate({**event, **change})

    def test_skips_stale_or_duplicate_attempts_without_reading(self):
        event, table, storage, run = fixture()
        storage.objects.clear()
        table.row["lease"] = "other"
        self.assertEqual(run(), {"ignored": True})
        del table.row["lease"]
        event["attempt"] = str(uuid4())
        self.assertEqual(run(), {"ignored": True})

    def test_checksum_and_size_fail_closed(self):
        for data in (b"invalid AUDIO", b"short"):
            event, table, storage, run = fixture()
            storage.objects[storage.source, event["versionId"]] = data
            self.assertEqual(run(), {"status": "failed"})
            self.assertNotIn("result", table.row)
            self.assertEqual(storage.copies, [])


@unittest.skipUnless(shutil.which("ffmpeg") and shutil.which("ffprobe"), "FFmpeg tools needed")
class MediaTests(unittest.TestCase):
    @staticmethod
    def tone(extension, codec):
        with tempfile.TemporaryDirectory() as work:
            path = Path(work) / ("source." + extension)
            subprocess.run(["ffmpeg", "-nostdin", "-v", "error", "-f", "lavfi",
                            "-i", "sine=frequency=340:duration=1.5", "-c:a", codec,
                            "-metadata", "title=Field test", "-metadata", "artist=Demo",
                            "-metadata", "album=Example", str(path)], check=True)
            return path.read_bytes()

    def test_formats_metadata_durations_and_pinned_copies(self):
        for ext, codec in [("mp3", "libmp3lame"), ("m4a", "aac"), ("m4a", "alac"),
                           ("wav", "pcm_s16le"), ("flac", "flac"),
                           ("aif", "pcm_s16be"), ("aiff", "pcm_s24be")]:
            with self.subTest(ext=ext, codec=codec):
                original = self.tone(ext, codec)
                event, table, storage, run = fixture(original, "Track." + ext.upper())
                self.assertEqual(run(), {"status": "ready"}, table.row)
                result = table.row["result"]
                root = "accepted/{owner}/{uploadId}/".format(**event)
                self.assertEqual(result["sourceKey"], root + result["sha256"] + ".mp3")
                mp3 = storage.objects[result["sourceKey"], result["versionId"]]
                self.assertEqual(digest(mp3), result["sha256"])
                self.assertEqual(result["bytes"], len(mp3))
                self.assertAlmostEqual(float(result["seconds"]), 1.5, delta=0.05)
                self.assertEqual(storage.objects[result["originalKey"], result["originalVersionId"]], original)
                self.assertNotIn("artwork", result)
                if ext == "mp3":
                    self.assertEqual(result["encoder"], "unchanged")
                    self.assertEqual(mp3, original)
                    self.assertEqual(len(storage.copies), 1)
                else:
                    self.assertRegex(result["encoder"], r"^ffmpeg/\S+ libmp3lame V2 44100Hz stereo ID3v2\.3$")
                    self.assertEqual(result["originalKey"], root+"originals/"+event["sha256"])
                    self.assertEqual(len(storage.copies), 2)
                    self.assertNotEqual(mp3, original)
                if ext not in ("aif", "aiff"):
                    self.assertEqual([result[k] for k in ("title", "artist", "album")],
                                     ["Field test", "Demo", "Example"])
                self.assertEqual(run(), {"ignored": True})

    @staticmethod
    def covered(extension="mp3", image="mjpeg"):
        with tempfile.TemporaryDirectory() as work:
            path = Path(work) / ("source." + extension)
            codec = {"mp3": "libmp3lame", "flac": "flac", "m4a": "aac"}[extension]
            subprocess.run(["ffmpeg", "-nostdin", "-v", "error", "-f", "lavfi",
                            "-i", "sine=frequency=340:duration=1.5", "-f", "lavfi",
                            "-i", "testsrc2=size=640x320:rate=1:duration=1",
                            "-map", "0:a:0", "-map", "1:v:0", "-c:a", codec, "-c:v", image,
                            "-threads", "1", "-disposition:v", "attached_pic",
                            "-metadata:s:v", "title=Private cover description", str(path)], check=True)
            return path.read_bytes()

    def test_bounded_private_cover_is_derived_from_original_for_mp3_and_converted_audio(self):
        for ext, image in (("mp3", "mjpeg"), ("flac", "png"), ("m4a", "mjpeg")):
            with self.subTest(ext=ext, image=image):
                original = self.covered(ext, image)
                event, table, storage, run = fixture(original, "track." + ext)
                self.assertEqual(run(), {"status": "ready"}, table.row)
                result = table.row["result"]
                cover = result["artwork"]
                key = "accepted/{owner}/{uploadId}/artwork/".format(**event) + result["sha256"] + ".jpg"
                data = storage.objects[key, "art-version"]
                self.assertEqual(cover, dict(key=key, versionId="art-version", sha256=digest(data), bytes=len(data)))
                self.assertLessEqual(len(data), 64 * 1024)
                self.assertNotIn(b"Private cover description", data)
                self.assertEqual(storage.objects[result["originalKey"], result["originalVersionId"]], original)
                info = subprocess.run(["ffprobe", "-v", "error", "-of", "json", "-show_entries",
                                       "stream=codec_name,width,height", "-i", "pipe:0"],
                                      input=data, capture_output=True, check=True)
                track, = json.loads(info.stdout)["streams"]
                self.assertEqual((track["codec_name"], track["width"], track["height"]), ("mjpeg", 320, 160))

    def test_malformed_oversize_or_unavailable_artwork_keeps_verified_audio(self):
        original = self.covered()
        first = original.index(b"\xff\xd8\xff")
        end = original.index(b"\xff\xd9", first) + 2
        broken = original[:first] + b"!" * (end - first) + original[end:]
        for failure in ("malformed", "checksum", "unavailable", "oversize"):
            with self.subTest(failure=failure):
                data = broken if failure == "malformed" else original
                _, table, storage, run = fixture(data)
                storage.cover_error = failure
                with patch("worker.MAX_COVER_BYTES", 4 if failure == "oversize" else 65536):
                    self.assertEqual(run(), {"status": "ready"}, table.row)
                self.assertNotIn("artwork", table.row["result"])
                self.assertFalse(any(key.endswith(".jpg") for key, _ in storage.objects))

    def test_cancel_discards_private_thumbnail_but_lost_ack_retains_it(self):
        data = self.covered()
        for mode in ("cancel", "lost_ack"):
            event, table, storage, run = fixture(data)
            setattr(table, mode, True)
            self.assertEqual(run(), {"ignored": True})
            if mode == "cancel":
                self.assertEqual(storage.objects, {(storage.source, event["versionId"]): data})
            else:
                cover = table.row["result"]["artwork"]
                self.assertIn((cover["key"], cover["versionId"]), storage.objects)

    def test_invalid_audio_is_sanitized(self):
        for name in ("secret.mp3", "secret.m4a", "secret.ogg"):
            _, table, storage, run = fixture(name=name)
            self.assertEqual(run(), {"status": "failed"})
            self.assertNotIn("secret", table.row["error"])
            self.assertEqual(storage.copies, [])

    def test_real_decoded_duration_is_bounded(self):
        _, table, storage, run = fixture(self.tone("wav", "pcm_s16le"), "test.wav")
        with patch("worker.MAX_SECONDS", 1):
            self.assertEqual(run(), {"status": "failed"})
        self.assertIn("400 minutes", table.row["error"])
        self.assertEqual(storage.copies, [])

    def test_cancel_releases_only_attempt_outputs_and_lost_ack_preserves_ready_bytes(self):
        original = self.tone("flac", "flac")
        for mode in ("cancel", "corrupt", "lost_ack"):
            event, table, storage, run = fixture(original, "test.flac")
            if mode == "corrupt":
                storage.corrupt = True
            else:
                setattr(table, mode, True)
            run()
            if mode == "lost_ack":
                self.assertEqual(table.row["status"], "ready")
                result = table.row["result"]
                self.assertIn((result["sourceKey"], result["versionId"]), storage.objects)
            else:
                self.assertNotIn("result", table.row)
                self.assertEqual(storage.objects, {(storage.source, event["versionId"]): original})


if __name__ == "__main__":
    unittest.main()
