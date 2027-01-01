"""Private dispatch and publication rehearsal. No inference, audio or cloud clients."""
from copy import deepcopy
import importlib.util
import json
import os
from pathlib import Path
import subprocess
import sys
from types import SimpleNamespace
import tempfile
import unittest
from unittest.mock import patch

from deploy.analysis import artifacts as a, broker, inference, preflight, publish, queue
from test_controller import funding
from test_publish import Objects
from test_queue import job


class LocalLedger(queue.Ledger):
    table = "fake"

    def __init__(self, *rows):
        self.items = {(r["pk"], r["sk"]): deepcopy(r) for r in rows}

    def encode(self, value):
        return deepcopy(value)

    def get(self, pk, sk="META"):
        return deepcopy(self.items.get((pk, sk), {}))

    def jobs(self):
        return [self.get("ANALYSIS#" + sk) for pk, sk in self.items if pk == queue.POINTERS]

    def commit(self, *rows, extra=()):
        updated = deepcopy(self.items)
        for operation in [self.put(r) for r in rows] + list(extra):
            if "Put" in operation:
                put = operation["Put"]
                row = put["Item"]
                key = (row["pk"], row["sk"])
                previous = put.get("ExpressionAttributeValues", {}).get(":r")
                a.require(previous == updated.get(key, {}).get("revision"))
                updated[key] = row
            elif "Delete" in operation:
                key = operation["Delete"]["Key"]
                del updated[(key["pk"], key["sk"])]
            else:
                a.require("ConditionCheck" in operation)
                a.require(self.get(queue.CONTROL)["dispatch"])
        self.items = updated


class LocalObjects(Objects):
    exceptions = SimpleNamespace(NoSuchKey=KeyError)

    def __init__(self):
        super().__init__()
        self.grants = []

    def generate_presigned_url(self, method, Params, ExpiresIn):
        self.grants.append((method, Params, ExpiresIn))
        return len(self.grants) - 1


def envelope(task, evidence, now, status="passed"):
    return a.encode(dict(schema="resonant/analysis-result/1", task=task, status=status,
                         evidence=evidence, evidenceSha256=a.sha(a.encode(evidence)), startedAt=now,
                         finishedAt=now + 1, metrics=dict(wallMs=1000, peakRssBytes=1024)))


class Rehearsal(unittest.TestCase):
    def prepare(self, recording=None):
        row = job(count=1)
        row.update(createdAt=100, reservedMicros=0)
        self.pk = row["pk"]
        self.owner, upload = row["job"]["owner"], row["job"]["uploadId"]
        track = row["job"]["tracks"][0]
        if recording:
            h = recording["sha256"]
            track.update(sha256=h, durationMs=round(recording["duration_s"] * 1000),
                         sourceKey=f"accepted/{self.owner}/{upload}/{h}.mp3")
        source = track["sha256"]
        self.library = "LIBRARY#" + self.owner
        self.db = LocalLedger(
            row, dict(pk=queue.CONTROL, sk="META", **funding()),
            dict(pk=queue.POOL, sk="META", state="running", requestId="r", started=100,
                 deadline=20000, leases={}),
            dict(pk=queue.POINTERS, sk=self.owner + "#" + upload),
            dict(pk=self.library, sk="META", owner=self.owner, imports=[dict(id=upload)], revision=1,
                 tracks=[dict(track, id=source, playableSha256=source, status="analyzing",
                              metadata=dict(title="Track", artist="Artist"))]))
        self.s3 = LocalObjects()

    def call(self, now, action="claim", **fields):
        return broker.broker(self.db, self.s3, dict(action=action, slot=0, run="r", **fields), now,
                             dict(STATE_BUCKET="state", UPLOAD_BUCKET="uploads"))

    def interrupt(self, grant, now, body):
        task = grant["task"]
        self.assertEqual(self.call(now + 1), {"wait": True})
        self.assertEqual(self.s3.grants[grant["source"]], ("get_object", dict(
            Bucket="uploads", Key=grant["track"]["sourceKey"], VersionId="v"), a.DRAIN))
        self.assertEqual(self.s3.grants[grant["write"]], ("put_object", dict(
            Bucket="state", Key=a.key(task), IfNoneMatch="*"), a.DRAIN))
        self.s3.data[a.key(task)] = body
        # Crash after immutable PUT and before ACK. The replacement lease must
        # commit the existing object without issuing another compute grant.
        self.assertEqual(self.call(now + 160), {"restored": True})
        self.assertEqual(len(self.s3.grants), 3)
        self.assertEqual(self.db.get(*broker.ref_key(task))["sha256"], a.sha(body))
        with self.assertRaises(a.Conflict):
            self.call(now + 161, "finish", token=grant["token"])

    def test_lost_ack_and_foreign_evidence(self):
        self.prepare()
        grant = self.call(110)
        with patch.object(a, "validate", return_value="passed"):
            self.interrupt(grant, 110, envelope(grant["task"], {}, 110))
            next_grant = self.call(300)
            task = next_grant["task"]
            self.assertNotEqual(grant["task"]["stage"], task["stage"])
            other = job()["job"]["owner"]
            foreign = a.task(other, task["sha256"], task["stage"])
            self.s3.data[a.key(task)] = envelope(foreign, {}, 300)
            self.call(302, "finish", token=next_grant["token"])
            row = self.db.get(self.pk)
            self.assertEqual(row["failures"][task["sha256"]][task["stage"]]["kind"], "conflict")
            self.assertEqual(self.db.get(*broker.ref_key(task)), {})
            self.assertNotEqual(self.call(303)["task"], task)

    def test_module_cache_is_private_and_weights_stay_offline(self):
        root = Path("/opt/resonant")
        with tempfile.TemporaryDirectory() as first, tempfile.TemporaryDirectory() as second:
            env = inference.stage_environment(root, Path(first))
            other = inference.stage_environment(root, Path(second))
            self.assertEqual(env["HF_HOME"], "/opt/resonant/models/huggingface")
            self.assertEqual(env["HF_HUB_OFFLINE"], "1")
            self.assertEqual(env["TRANSFORMERS_OFFLINE"], "1")
            cache = Path(env["HF_MODULES_CACHE"])
            self.assertEqual(cache.parent, Path(first))
            cache.mkdir()
            (cache / "__init__.py").touch()
            self.assertFalse(Path(other["HF_MODULES_CACHE"]).exists())
        self.assertFalse(cache.exists())

    def test_section_worker_imports_standard_queue(self):
        with tempfile.TemporaryDirectory() as folder:
            command = inference.section_command(sys.executable, folder)
            script = Path(command[-2])
            self.assertEqual(script.name, "sections.py")
            # Run a tiny probe beside a conflicting queue.py, as in the image.
            probe = Path(folder) / script.name
            probe.write_text("from queue import Queue\nassert Queue().empty()\n")
            (probe.parent / "queue.py").write_text("raise RuntimeError('shadowed queue')\n")
            command[-2] = str(probe)
            subprocess.run(command, cwd=folder, check=True, env={**os.environ, "PYTHONPATH": folder})

    def test_image_lock_pins(self):
        folder = Path(__file__).resolve().parents[1]
        for name, expected in preflight.LOCKS.items():
            parent = folder.parent / "first-release" if name.startswith("requirements-") else folder
            if name == "requirements-aws.lock":
                parent = folder.parent / "serverless"
            self.assertEqual(a.sha((parent / name).read_bytes()), expected)

    def test_repair_is_limited_to_failed_key_intervals(self):
        result = SimpleNamespace(status="failed", error="KeyEstimates: Invalid key intervals")
        self.assertTrue(inference.duration_error("key_sheetsage2", result))
        self.assertFalse(inference.duration_error("rhythm", result))
        result.status = "passed"
        self.assertFalse(inference.duration_error("key_sheetsage2", result))
        result.status, result.error = "failed", "KeyEstimates: Invalid musical key"
        self.assertFalse(inference.duration_error("key_sheetsage2", result))

    @unittest.skipUnless(importlib.util.find_spec("soundfile") and importlib.util.find_spec("numpy"),
                         "optional CPU audio I/O dependencies")
    def test_decoder_roundtrip_and_duration_fence_with_silence(self):
        import numpy as np
        import soundfile as sf
        with tempfile.TemporaryDirectory() as name:
            source = Path(name) / "silence.wav"
            samples = np.zeros((90000, 2), dtype="float32")
            sf.write(source, samples, 44100, subtype="FLOAT")
            d = inference.lossless_wav(source, Path(name) / "verified.wav", 1.95)
            self.assertEqual(d["pcm_sha256"], a.sha(samples.tobytes()))
            self.assertEqual(d["frames"], len(samples))
            for i, reported in enumerate([.5, len(samples) / 44100, 2.2]):
                with self.assertRaises(a.Conflict):
                    inference.lossless_wav(source, Path(name) / f"invalid-{i}.wav", reported)

    @unittest.skipUnless(os.getenv("RESONANT_DEFAULT_EVIDENCE"), "private saved analysis")
    def test_linux_identities_and_historical_key_recovery(self):
        from prompt_to_playlist import specialists, supervised
        folder = Path(__file__).resolve().parents[1]
        pins = [folder / "playlist.lock", folder.parent / "first-release/requirements-cpu.lock"]
        versions = dict(line.split("==", 1) for lock in pins
                        for line in lock.read_text().splitlines() if "==" in line)
        with patch("importlib.metadata.version", side_effect=versions.__getitem__):
            for stage in specialists.STAGES:
                self.assertEqual(specialists.identity(stage), a.PINS[stage]["model_id"])
        self.assertEqual(supervised.identity(), a.PINS["emotion_music2emo"]["model_id"])
        path = Path(os.environ["RESONANT_DEFAULT_EVIDENCE"]) / "migration"
        recovery, = (path / "r03/evidence/recovery/r03").glob("*.json")
        d = json.loads(recovery.read_bytes())
        h = d["mp3_sha256"]
        run = json.loads((path / "r04/accepted/complete.json").read_bytes())
        recording = next(t for t in run["tracks"] if t["sha256"] == h)
        duration_ms = round(recording["duration_s"] * 1000)
        stage = "key_sheetsage2"
        entry = recording["stages"][stage]
        saved = json.loads((path / "snapshot/features" / f"{h}.json").read_bytes())
        result = next(r for r in saved["algorithms"] if r["algorithm_id"] == stage)
        raw = dict(source_sha256=h, config=run["configs"][entry["config"]], decoder_evidence=d,
                   checkpoint_digest="d" * 64, result=result)
        task = a.task(job()["job"]["owner"], h, stage)
        self.assertEqual(a.validate(task, raw, duration_ms), entry["status"])
        for invalid in [dict(identical_samples=False), dict(mp3_sha256="0" * 64),
                        dict(frames=d["frames"] + 1), dict(mp3_reported_seconds=10)]:
            with self.assertRaises(a.Conflict):
                a.validate(task, dict(raw, decoder_evidence=dict(d, **invalid)), duration_ms)

    @unittest.skipUnless(os.getenv("RESONANT_DEFAULT_EVIDENCE"), "private saved analysis")
    def test_prior_linux_bundle_and_all_stages_through_private_publication(self):
        path = Path(os.environ["RESONANT_DEFAULT_EVIDENCE"]) / "migration"
        assets = json.loads((path / "prepared-inputs.json").read_bytes())
        inventory = {k: [v["size"], v["sha256"]] for k, v in assets.items() if k.startswith("output/")}
        self.assertEqual(a.sha(a.encode(inventory)), preflight.MODEL_DIGEST)
        self.assertEqual({k.split("/")[1] for k in inventory}, preflight.MODEL_DIRS)
        run = json.loads((path / "r04/accepted/complete.json").read_bytes())
        t = next(r for r in run["tracks"] if all(s["origin"] == "gcp" for s in r["stages"].values()))
        self.prepare(t)
        h = t["sha256"]
        saved = json.loads((path / "snapshot/features" / f"{h}.json").read_bytes())
        algorithms = {r["algorithm_id"]: r for r in saved["algorithms"]}
        stages = set()
        for i in range(len(a.STAGES)):
            now = 110 + 200 * i
            grant = self.call(now)
            task = grant["task"]
            stage = task["stage"]
            self.assertNotIn(stage, stages)
            stages.add(stage)
            entry = t["stages"][stage]
            if stage == "allin1":
                raw = json.loads((path / "snapshot/sections" / f"{h}.json").read_bytes())
            else:
                raw = dict(source_sha256=h, config=run["configs"][entry["config"]],
                           checkpoint_digest="d" * 64, result=algorithms[stage])
            body = envelope(task, raw, now, entry["status"])
            if i == 0:
                self.interrupt(grant, now, body)
            else:
                self.s3.data[a.key(task)] = body
                self.assertTrue(self.call(now + 2, "finish", token=grant["token"])["ok"])
            self.assertEqual(self.db.get(self.pk)["progress"]["ready"], 0)
        self.assertEqual(stages, set(a.STAGES))
        row = self.db.get(self.pk)
        self.assertEqual(row["state"], "publishing")
        self.assertEqual(row["workerMs"], 12000)
        self.assertEqual(publish.publish(self.db, self.s3, "state", row, 3000), 1)
        row = self.db.get(self.pk)
        self.assertEqual((row["state"], row["progress"]["ready"]), ("complete", 1))
        self.assertEqual(publish.publish(self.db, self.s3, "state", row, 3050), 0)
        self.assertFalse(self.db.jobs())
        library = self.db.get(self.library)
        track = library["tracks"][0]
        self.assertEqual(track["status"], "ready")
        self.assertEqual(a.sha(self.s3.data[track["featuresKey"]]), track["featuresSha256"])
        index = "catalogs/" + library["engineReleaseId"] + "/index.json"
        self.assertEqual(json.loads(self.s3.data[index])["owner"], self.owner)
