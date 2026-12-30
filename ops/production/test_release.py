import base64
import io
import json
import os
import unittest
import zipfile
from unittest.mock import patch

from . import build, controller, gate, stack
from .bundle import route
from .build import encode, sha


class Memory:
    def __init__(self):
        self.data = {}
        self.versions = {}
        self.aliases = {"api": "27", "worker": "13", "mix": "12"}
        self.invalidations = []

    def write(self, key, body, public=False, etag=None):
        if etag != self.data.get(key, (None, None))[1]:
            raise ValueError("race")
        ver = str(len(self.versions) + 1)
        self.versions[ver] = self.data[key] = (body, sha(body), ver)
        return ver

    def read(self, key, public=False, version=None):
        return self.versions[version] if version else self.data[key]

    def alias(self, service):
        return {"FunctionVersion": self.aliases[service], "RevisionId": "revision"}

    def switch(self, service, revision, version):
        self.aliases[service] = version

    def refresh(self, items):
        self.invalidations.append(set(items))

    def guard(self, state):
        if state["aliases"] != self.aliases:
            raise ValueError("guard")

    def secret(self, name):
        return "{}"


class Release(unittest.TestCase):
    def setUp(self):
        self.cloud = Memory()
        self.event = dict(sha="a"*40, digest="b"*64, run="r10-1")
        self.old = dict(aliases=self.cloud.aliases.copy(), run="seed", pointers={})
        self.new = dict(libraryPolicy={"mode":"default-personal", "defaultReleaseId":"a"*64,
                        "probe":"c"*64, "manifestSha256":"b"*64}, release="e"*64, probe="d"*64, aliases=dict(api="28", worker="14", mix="13"), run="r10-1", pointers={})
        pending = {}
        for key in ("index.html", "library/current.json"):
            version = self.cloud.write(key, b"old")
            self.old["pointers"][key] = dict(sha=sha(b"old"), version=version)
            self.new["pointers"][key] = dict(sha=sha(b"new"))
            pending[key] = base64.b64encode(b"new").decode()
        self.cloud.write(controller.ACTIVE, encode(self.old))
        self.cloud.write(controller.LOCK, encode(None))
        with patch.object(controller, "prepare", return_value=dict(before=self.old, after=self.new, pending=pending)):
            self.run_phase("stage")

    def run_phase(self, phase):
        controller.execute(self.cloud, dict(self.event, phase=phase))

    def restored(self):
        self.assertEqual(self.old["aliases"], self.cloud.aliases)
        for k in self.old["pointers"]:
            self.assertEqual(b"old", self.cloud.read(k)[0])
        self.assertIsNone(json.loads(self.cloud.read(controller.LOCK)[0]))
        self.assertEqual("seed", json.loads(self.cloud.read(controller.ACTIVE)[0])["run"])
        self.assertNotIn("libraryPolicy", json.loads(self.cloud.read(controller.ACTIVE)[0]))

    def test_partial_write_and_idempotent_recovery(self):
        write = self.cloud.write

        def fail(key, *args):
            if key == "library/current.json":
                raise TimeoutError
            return write(key, *args)

        with patch.object(self.cloud, "write", fail), self.assertRaises(TimeoutError):
            self.run_phase("apply")
        self.assertEqual(self.cloud.read("index.html")[0], b"new")
        self.run_phase("rollback")
        self.run_phase("rollback")
        self.restored()

    def test_failed_production_probe(self):
        self.run_phase("apply")
        self.assertEqual(self.new["aliases"], self.cloud.aliases)
        with patch.object(controller, "verify", side_effect=TimeoutError), self.assertRaises(TimeoutError):
            self.run_phase("verify")
        self.run_phase("rollback")
        self.assertEqual(2, len(self.cloud.invalidations))
        self.restored()

    def test_external_change_is_not_overwritten(self):
        self.run_phase("apply")
        self.cloud.aliases["mix"] = "99"
        with self.assertRaises(ValueError):
            self.run_phase("rollback")
        self.assertEqual("99", self.cloud.aliases["mix"])
        self.assertEqual("27", self.cloud.aliases["api"])
        self.assertEqual(b"old", self.cloud.read("index.html")[0])
        self.assertIsNotNone(json.loads(self.cloud.read(controller.LOCK)[0]))

    def test_commit_only_after_verified(self):
        with self.assertRaises(ValueError):
            controller.execute(self.cloud, dict(self.event, run="r11-1", phase="stage"))
        self.run_phase("apply")
        self.assertEqual("seed", json.loads(self.cloud.read(controller.ACTIVE)[0])["run"])
        with patch.object(controller, "verify") as probe:
            self.run_phase("verify")
        probe.assert_called_once()
        self.assertEqual("r10-1", json.loads(self.cloud.read(controller.ACTIVE)[0])["run"])
        self.assertIsNone(json.loads(self.cloud.read(controller.LOCK)[0]))


class Guardrails(unittest.TestCase):
    def test_package(self):
        self.assertIsNone(route("output/library.mp3"))
        self.assertIsNone(route("deploy/serverless/api/membership.json"))
        self.assertIsNone(route("packages/web-player/public/config.json"))
        self.assertEqual(("mix", "worker.py"), route("deploy/serverless/mix/worker.py"))
        with self.assertRaises(ValueError):
            build.changes({}, {"deploy/serverless/requirements.lock": b"new"})
        with zipfile.ZipFile(io.BytesIO(stack.package())) as z:
            self.assertIn("production/controller.py", z.namelist())
            self.assertFalse(any("test" in n or n.endswith(".json") for n in z.namelist()))

    def test_keep_private_changes_and_reject_conflicts(self):
        base = b"0\n1\n2\n3\n4\n5\n6\n7\n8\n9\n"
        hosted = base.replace(b"1", b"hosted")
        self.assertEqual(hosted.replace(b"9", b"new"), build.reconcile(hosted, base, base.replace(b"9", b"new")))
        with self.assertRaises(ValueError):
            build.reconcile(hosted, base, base.replace(b"1", b"other"))

    def test_controller_boundary(self):
        plan = stack.definition("arn")["States"]
        for phase in ("Stage", "Apply", "Verify"):
            self.assertEqual(plan[phase]["Catch"][0]["Next"], "Rollback")
        self.assertEqual(plan["Rollback"]["Next"], "Failed")
        self.assertEqual(plan["Rollback"]["Catch"][0]["Next"], "RecoveryFailed")
        cfg = stack.template("1", "region", "art", "site", "cdn", "group", "repo", "/origin", "key", "repo:user/repo")
        role = cfg["Resources"]["GitHub"]["Properties"]
        actions = role["Policies"][0]["PolicyDocument"]["Statement"]
        self.assertEqual({"s3:PutObject", "states:StartExecution", "states:DescribeExecution"},
                         {s["Action"] for s in actions})
        self.assertIn("refs/heads/main", json.dumps(role["AssumeRolePolicyDocument"]))

    def test_gate(self):
        good = [{"sha": "x"}], [[{"merged_at": "now", "head": {"sha": "y"}, "base": {"ref": "main"}, "merge_commit_sha": "x", "number": 1}]]
        runs = [{"workflow_runs": [{"head_sha": "x", "conclusion": "success"}]}]
        with patch.dict(os.environ, {"GITHUB_RUN_ID": "7"}), patch.object(gate, "api") as api:
            api.side_effect = [[{"sha": "other"}]]
            self.assertFalse(gate.ready("x"))
            api.side_effect = [good[0], [[]]]
            self.assertFalse(gate.ready("x"))
            for result in ("success", "failure"):
                check = dict(name="Resonant tests", status="completed", conclusion=result, details_url="link")
                own = dict(status="in_progress", conclusion=None, details_url="/actions/runs/7/job/12")
                api.side_effect = [*good, runs] + [[{"check_runs": [check, own]}], [{"statuses": []}]] * 2
                if result == "success":
                    self.assertTrue(gate.ready("x"))
                else:
                    with self.assertRaises(SystemExit):
                        gate.ready("x")
