from hashlib import sha256
import io
import json
import os
from pathlib import Path
import sys
from uuid import uuid4

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from runtime.catalogs import Policy, default_mix, load_engine
from runtime.default_planner import DefaultPlanner


def test_dual_binding_allows_legacy_personal_jobs_only_for_owner(tmp_path):
    owner, listener = str(uuid4()), str(uuid4())
    personal, default = "a" * 64, "b" * 64
    path = tmp_path / "policy.json"
    policy = Policy.load(personal, path)
    assert not policy.admits(default)
    with pytest.raises(ValueError):
        policy.bind(dict(owner=owner, libraryId="default", releaseId=personal))
    path.write_text(json.dumps(dict(defaultReleaseId=default, personalUserId=owner)))
    policy = Policy.load(personal, path)
    for user in (owner, listener):
        assert policy.bind(dict(owner=user, libraryId="default", releaseId=default)) == "default"
    assert policy.bind(dict(owner=owner, releaseId=personal)) == "personal"
    assert policy.bind(dict(owner=owner, libraryId="personal", releaseId=personal)) == "personal"
    for row in (dict(owner=listener, releaseId=personal),
                dict(owner=listener, libraryId="personal", releaseId=personal),
                dict(owner=owner, libraryId="personal", releaseId=default),
                dict(owner=owner, libraryId="default", releaseId=personal),
                dict(owner=owner, releaseId=default)):
        with pytest.raises(ValueError):
            policy.bind(row)
    path.write_text("{}")
    with pytest.raises(ValueError):
        Policy.load(personal, path)


class Offline:
    def __init__(self, objects):
        self.objects = objects
        self.requests = []

    def get_object(self, *, Bucket, Key):
        assert Bucket == "state"
        self.requests.append(Key)
        raw = self.objects[Key]
        return {"ContentLength": len(raw), "Body": io.BytesIO(raw)}


def test_pinned_cache_verifies_both_index_and_payload(tmp_path):
    ids = [f"{n:064x}" for n in range(100)]
    data = json.dumps([dict(id=h, sha256=h, sections=[{}]) for h in ids]).encode()
    index = json.dumps(dict(schema="resonant/default-index/1", libraryId="default",
                            audio=dict.fromkeys(ids, 20),
                            engines=dict(dj=dict(bytes=len(data), sha256=sha256(data).hexdigest())))).encode()
    release = sha256(index).hexdigest()
    base = "catalogs/" + release + "/"
    store = Offline({base + "index.json": index, base + "dj.json": data})
    for _ in range(2):
        rows = default_mix(store, "state", release, tmp_path)
        assert rows[ids[0]]["object_key"] == f"library/{base}media/{ids[0]}.mp3"
    assert len(store.requests) == 2
    for p in tmp_path.iterdir():
        p.write_bytes(b"corrupt")
    store.objects[base + "dj.json"] = data[:-1] + b"x"
    with pytest.raises(ValueError):
        default_mix(store, "state", release, tmp_path)
    with pytest.raises(ValueError):
        load_engine(store, "state", "../../foreign", "dj", tmp_path)


@pytest.mark.skipif(not os.getenv("RESONANT_DEFAULT_EXPORT"), reason="private export not supplied")
def test_offline_default_engine_replay(tmp_path):
    from dj_collection_set_builder.render_timing import render_coordinates
    from prompt_to_playlist.estimator_profiles import PROFILES
    root = Path(os.environ["RESONANT_DEFAULT_EXPORT"])
    assets = json.loads((root / "upload-plan.json").read_bytes())
    store = Offline({e["key"]: Path(e["localPath"]).read_bytes() for e in assets["uploads"]
                     if e["bucket"] == "state"})
    rows = json.loads((root / "membership.json").read_bytes())["tracks"]
    plan = DefaultPlanner(store, "state", assets["releaseId"], None, tmp_path)
    for profile in PROFILES:
        for scope in [rows, rows[::-33]]:
            catalog, vocabulary = plan.select(scope, profile)
            assert [t.track_id for t in catalog.tracks] == [r["id"] for r in scope]
            assert vocabulary.descriptors
            if profile == "quality":
                assert all(t.semantic_audio and "openmic:piano" in t.preference_scores for t in catalog.tracks)
    for invalid in [[], rows[:1] * 2, [dict(rows[0], sha256=rows[1]["sha256"])]]:
        with pytest.raises(ValueError):
            plan.select(invalid, "quality")
    mix = default_mix(store, "state", assets["releaseId"], tmp_path)
    assert len([render_coordinates(row) for row in mix.values()]) == 100
    assert len(store.requests) == 3
