"""The offline integration check only runs with an explicitly selected private snapshot."""
import json
import os
from pathlib import Path
import sys

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from export_default import export, inventory, public_features, STAGES, verified


def candidate():
    stages = STAGES | {"allin1"}
    return dict(schema="resonant/default-library/1", policy="maest-top6-v1",
                feature_version="selected-estimators-v3-character120", counts=dict.fromkeys(stages, 100),
                tracks=[dict(id=f"R{i:03}", sha256=f"{i:064x}", acquisition="FMA",
                             category="Electronic" if i < 60 else "Other",
                             license=dict(cc0="https://creativecommons.org/publicdomain/zero/1.0/",
                                          notice_sha256="b" * 64, page_sha256="a" * 64),
                             stages={s: dict(status="passed") for s in stages}) for i in range(100)])


def test_reviewed_inventory_only():
    doc = candidate()
    assert len(inventory(doc)) == 100
    for field, value in (("id", "../x"), ("sha256", "0" * 64), ("category", "Other"),
                         ("stages", {}), ("license", {"cc0": "unknown"})):
        doc = candidate()
        doc["tracks"][1][field] = value
        with pytest.raises(ValueError):
            inventory(doc)


def test_corrupt_bytes_rejected():
    with pytest.raises(ValueError):
        verified(b"wrong", dict(bytes=5, sha256="0" * 64))


def test_browser_allowlist_excludes_tags_and_vectors():
    doc = dict(sha256="a" * 64, duration_s=20, status="complete", policy="policy",
               quality_status="complete", feature_version="test", genres=[], algorithms=[
                   dict(algorithm_id="metadata", status="passed", values=dict(encoded_tags="private", codec="mp3")),
                   dict(algorithm_id="semantic_audio", status="passed", values=dict(
                       segments=[{"embedding": "private"}], descriptors={})),
               ])
    result = public_features(doc)
    assert "private" not in json.dumps(result)
    assert result["algorithms"][0]["values"] == {"codec": "mp3"}


@pytest.mark.skipif(not os.getenv("RESONANT_DEFAULT_EVIDENCE"), reason="private evidence not supplied")
def test_saved_candidate(tmp_path):
    output = tmp_path / "export"
    version = export(Path(os.environ["RESONANT_DEFAULT_EVIDENCE"]), output, "resonant-offline")
    plan = json.loads((output / "upload-plan.json").read_bytes())
    assert len({entry["key"] for entry in plan["uploads"]}) == 109
    for entry in plan["uploads"]:
        prefix = "catalogs/" if entry["bucket"] == "state" else "library/catalogs/"
        assert entry["key"].startswith(prefix + version + "/")
        verified(Path(entry["localPath"]).read_bytes(), entry)
    assert not list(output.rglob("*.mp3"))
