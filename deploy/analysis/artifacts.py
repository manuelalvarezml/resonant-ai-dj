"""Pure stage contract shared by the Linux runner and the private grants service."""
import hashlib
import json
import math
from pathlib import Path
import re

from .sections import validate_segments

FEATURE = "selected-estimators-v3-character120"
POLICY = "maest-top6-v1"
PLAYLIST = ("metadata", "loudness", "rhythm", "semantic", "genre_maest", "semantic_audio",
            "emotion_music2emo", "vocal_musicnn", "aggression_vggish", "instrument_passt", "key_sheetsage2")
STAGES = (*PLAYLIST, "allin1")
PINS = json.loads(Path(__file__).with_name("estimators.json").read_bytes())
UUID = re.compile("[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}")
SHA = re.compile("[a-f0-9]{64}")
MAX_ARTIFACT = 4 * 1024**2
STAGE_TIMEOUT = 1800
DRAIN = STAGE_TIMEOUT + 180


class Conflict(ValueError):
    """An immutable result exists but is not fit for reuse. Never overwrite it."""


def require(value):
    if not value:
        raise Conflict("Unverified analysis evidence")


def encode(value):
    return json.dumps(value, sort_keys=True, separators=(",", ":"), allow_nan=False).encode()


def sha(raw):
    return hashlib.sha256(raw).hexdigest()


def task(owner, source, stage):
    require(UUID.fullmatch(owner) and SHA.fullmatch(source) and stage in STAGES)
    return dict(schema="resonant/analysis-task/1", owner=owner, libraryId="personal",
                sha256=source, stage=stage, featureVersion=FEATURE, policy=POLICY,
                profile=sha(encode(dict(pin=PINS[stage], feature=FEATURE, policy=POLICY))))


def key(t):
    require(t == task(t["owner"], t["sha256"], t["stage"]))
    return f"analysis/{t['owner']}/{t['sha256']}/{t['profile']}/{t['stage']}.json"


def validate(t, evidence, duration_ms):
    s, source = t["stage"], t["sha256"]
    pin = PINS[s]
    require(evidence["source_sha256"] == source)
    if s == "allin1":
        require(all(evidence[k] == v for k, v in pin.items()))
        require(abs(evidence["duration_s"] - duration_ms / 1000) <= .15)
        validate_segments(evidence["segments"], evidence["duration_s"])
        return "passed"
    result = evidence["result"]
    require(SHA.fullmatch(evidence["checkpoint_digest"])
            and sha(encode(evidence["config"])) == pin["config"]
            and result["algorithm_id"] == s and result["status"] in ("passed", "warning")
            and result["implementation"] == pin["implementation"]
            and result["implementation_version"] == pin["version"])
    v = result["values"]
    for field in ("encoder_id", "model_id"):
        if field in pin:
            require(v[field] == pin[field])
    if "decoder_evidence" in evidence:
        d = evidence["decoder_evidence"]
        require(s == "key_sheetsage2" and d["policy"] == "soundfile-lossless-f32-v1"
                and d["mp3_sha256"] == source and d["identical_samples"] is True
                and SHA.fullmatch(d["wave_sha256"]) and SHA.fullmatch(d["pcm_sha256"])
                and d["decoder"] and 8000 <= d["rate"] <= 48000 and d["frames"] > 0
                and d["frames"] / d["rate"] == d["decoded_duration_s"]
                and .001 < d["decoded_duration_s"] - d["mp3_reported_seconds"] < 1
                and abs(d["mp3_reported_seconds"] - duration_ms / 1000) <= .25
                and abs(d["decoded_duration_s"] - v["duration_s"]) < .001)
    if s == "genre_maest":
        require(len(v["scores"]) == 519 and all(0 <= n <= 1 for n in v["scores"].values()))
    if s == "rhythm":
        require(math.isfinite(v["bpm"]) and v["bpm"] > 0)
        for name in ("beats_s", "downbeats_s"):
            times = v[name]
            require(len(times) >= 2 and times == sorted(set(times)) and times[0] >= 0
                    and times[-1] <= duration_ms / 1000 + 1)
    if s == "semantic_audio":
        require(len(v["descriptors"]) == 120 and v["segments"]
                and all(len(segment["embedding"]) == 512 for segment in v["segments"]))
    if s == "metadata":
        require(v["codec"] == "mp3" and abs(v["duration_s"] - duration_ms / 1000) <= .25)
    if s == "loudness":
        require(math.isfinite(v["integrated_lufs"]))
    return result["status"]


def read(t, raw, duration_ms):
    try:
        require(len(raw) <= MAX_ARTIFACT)
        result = json.loads(raw)
        require(result["schema"] == "resonant/analysis-result/1" and result["task"] == t
                and result["status"] == validate(t, result["evidence"], duration_ms)
                and result["evidenceSha256"] == sha(encode(result["evidence"]))
                and result["finishedAt"] >= result["startedAt"] > 0
                and result["metrics"]["wallMs"] >= 0 and result["metrics"]["peakRssBytes"] >= 0)
        return result
    except (TypeError, KeyError, ValueError, IndexError, OverflowError) as exc:
        raise Conflict("Stored evidence requires review") from exc


def process(t, duration_ms, store, compute):
    """Recover a durable result before obtaining any audio or starting a model."""
    name = key(t)
    record = store.get(name)
    if record is None:
        result = compute()
        status = validate(t, result["evidence"], duration_ms)
        raw = encode(dict(result, schema="resonant/analysis-result/1", task=t, status=status,
                          evidenceSha256=sha(encode(result["evidence"]))))
        read(t, raw, duration_ms)
        created = store.create(name, raw)
        record = store.get(name)
        if record is None:
            raise RuntimeError("Awaiting checkpoint readback")
        if created:
            require(record[0] == raw)
    raw, version = record
    result = read(t, raw, duration_ms)
    require(version and version != "null")
    return dict(key=name, bytes=len(raw), sha256=sha(raw), versionId=version,
                status=result["status"], finishedAt=result["finishedAt"], metrics=result["metrics"])
