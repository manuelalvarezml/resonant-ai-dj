import io
import json
import unittest
import uuid
import zipfile
from email.message import Message
from unittest.mock import patch
from . import catalog, verify, build
from .build import encode, sha


def tracks(name, count):
    return [{"id": str(i), "sha256": sha((name + str(i)).encode())} for i in range(count)]


class Catalog(unittest.TestCase):
    def setUp(self):
        self.user = str(uuid.uuid4())
        self.personal = tracks("private", 187)
        self.state = dict(commit="f"*40, run="r12-1", release="a"*64, probe=self.personal[0]["sha256"],
                          assets={}, app="app", pointers={})
        self.manifest = encode(dict(trackCount=100, releaseId="b"*64))
        self.approval = dict(previousRun=self.state["run"], commit=self.state["commit"], tracks=tracks("cc0", 100),
                             defaultReleaseId="b"*64, manifestSha256=sha(self.manifest),
                             personalReleaseId=self.state["release"], personalUserId=self.user)
        buf = io.BytesIO()
        with zipfile.ZipFile(buf, "w") as z:
            z.writestr("membership.json", encode(dict(releaseId=self.state["release"], tracks=self.personal)))
        self.archive = buf.getvalue()

    def promote(self, **changes):
        return catalog.promote(self.state, dict(self.approval, **changes), self.archive, self.user)

    def test_promotion(self):
        self.assertIsNone(catalog.policy(self.state))
        selected, body, binding = self.promote()
        self.assertEqual(json.loads(body)["libraries"][1]["tracks"], self.personal)
        self.assertEqual(json.loads(binding)["defaultReleaseId"], selected["defaultReleaseId"])
        new = build.api_package(self.archive, {}, {}, None, body)
        with zipfile.ZipFile(io.BytesIO(new)) as z:
            self.assertEqual(z.read("membership.json"), body)
        for change in (dict(commit="z"*40), dict(previousRun="old"), dict(personalUserId=str(uuid.uuid4())),
                       dict(tracks=self.personal[:100]), dict(defaultReleaseId="a"*64),
                       dict(manifestSha256=""), dict(tracks=[])):
            with self.assertRaises(ValueError):
                self.promote(**change)
        with self.assertRaises(ValueError):
            catalog.policy({"libraryPolicy": {"mode": "allow"}})

    def test_probes(self):
        selected = self.promote()[0]
        cred = {k: dict(username=k, id=k, password="fixture") for k in ("owner", "listener")}
        calls = []
        uploads = []
        private = []
        owner_mix = dict(id="owner-job", parentId="parent", status="complete")

        def request(path, session=None, expected=200, data=None, head=False):
            headers = Message()
            headers["Location"] = "/login/index.html"
            user = (session or {}).get("X-Resonant-User")
            calls.append((user, path, expected))
            if path == "/api/session/login":
                who = data["identifier"]
                libs = [dict(id="default", releaseId="b"*64, trackCount=100)]
                if who == "owner":
                    libs.append(dict(id="personal", releaseId="a"*64))
                return encode(dict(user=dict(id=who, role=who), csrf="fixture", libraries=libs,
                                   libraryAccess=who == "owner" or "libraryPolicy" in self.state)), headers
            if path == "/api/session" and user == "listener":
                return encode(dict(user=dict(id=user), libraries=uploads)), headers
            if path == "/api/personal":
                return encode(uploads[0]), headers
            if path == "/api/mixes" and expected == 200:
                return encode(dict(mixes=[owner_mix] if user == "owner" else private)), headers
            if path.endswith("?view=prompt") and user == "owner":
                return encode(dict(prompt="example", original=True)), headers
            if path.endswith("/index.html"):
                return b"<title>Resonant", headers
            if path == "/library/current.json" and expected == 200:
                return encode(dict(releaseId="a"*64, trackCount=187)), headers
            if path.endswith("current.json") and expected == 200:
                return self.manifest, headers
            return b'{"mixes":[]}', headers

        with patch.object(verify, "request", request):
            verify.verify(self.state, cred)
            self.assertIn(("listener", "/api/mixes", 403), calls)
            calls.clear()
            self.state["libraryPolicy"] = selected
            verify.verify(self.state, cred)
            self.assertIn(("listener", "/api/mixes", 200), calls)
            self.assertIn(("listener", "/api/mixes", 403), calls)
            self.assertIn(("listener", "/media/" + self.state["probe"] + ".mp3", 403), calls)
            self.assertIn(("listener", "/library/catalogs/" + "b"*64 + "/current.json", 200), calls)
            calls.clear()
            selected["uploadResources"] = {"bucket": "fixture"}
            verify.verify(self.state, cred)
            self.assertIn(("listener", "/api/profile", 403), calls)
            calls.clear()
            uploads.append(dict(id="personal", releaseId="c"*64, manifestPath="/api/personal",
                                trackCount=2, readyCount=0, revision=1))
            verify.verify(self.state, cred)
            self.assertIn(("listener", "/api/profile", 200), calls)
            self.assertIn(("listener", "/api/personal/media/" + self.state["probe"], 403), calls)
            self.assertIn(("listener", "/api/mixes/owner-job?view=prompt", 404), calls)
            self.assertNotIn(("listener", "/api/mixes", 403), calls)
            private.append(owner_mix)
            with self.assertRaisesRegex(ValueError, "Owner mix disclosed"):
                verify.verify(self.state, cred)
            private.clear()
            uploads[0]["releaseId"] = self.state["release"]
            with self.assertRaisesRegex(ValueError, "Invalid listener catalog"):
                verify.verify(self.state, cred)
            self.manifest += b" "
            with self.assertRaisesRegex(ValueError, "manifest mismatch"):
                verify.verify(self.state, cred)

    def test_worker_helper_in_both_images(self):
        delta = build.changes({}, {"deploy/serverless/runtime/catalogs.py": b"pass"})
        self.assertEqual(delta["worker"]["runtime/catalogs.py"], delta["mix"]["catalogs.py"])

    def test_private_resolution_is_scoped_to_all_input_bytes(self):
        key = "src/player.js"
        inputs = (b"deployed", b"base", b"proposed")
        path = build.review_key(key, *inputs)
        doc = dict(key=key, hosted=sha(inputs[0]), original=sha(inputs[1]), updated=sha(inputs[2]),
                   replacement="both", sha256=sha(b"both"))

        def read(name):
            self.assertEqual(path, name)
            return encode(doc)
        self.assertEqual(build.resolved(key, *inputs, read), b"both")
        with self.assertRaises(ValueError):
            build.resolved(key, *inputs, None)
        for index in range(3):
            changed = list(inputs)
            changed[index] += b"!"
            with self.assertRaises(ValueError):
                build.resolved(key, *changed, lambda name: encode(doc))
        doc["replacement"] = "tampered"
        with self.assertRaises(ValueError):
            build.resolved(key, *inputs, read)
        with self.assertRaises(ValueError):
            build.resolved("config.json", *inputs, read)

    def test_separate_upload_install_preserves_catalog_and_account(self):
        selected, body, _ = self.promote()
        state = dict(self.state, libraryPolicy=selected)
        api = build.api_package(self.archive, {}, {}, None, body)
        record = dict(self.approval, operation="install-uploads",
                      uploadBucket="resonant-uploads-111111111111-us-east-2",
                      prepareAlias="arn:aws:lambda:us-east-2:111111111111:function:prepare:live")
        after, membership, binding = catalog.install_uploads(state, record, api, self.user)
        self.assertEqual(json.loads(membership)["libraries"], json.loads(body)["libraries"])
        self.assertEqual(after["uploadResources"]["bucket"], json.loads(binding)["uploadBucket"])
        with self.assertRaises(ValueError):
            catalog.install_uploads(state, dict(record, uploadBucket="another"), api, self.user)
        with self.assertRaises(ValueError):
            catalog.install_uploads(state, record, api, str(uuid.uuid4()))
