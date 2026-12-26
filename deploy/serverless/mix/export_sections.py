"""Build a minimal, private section bank from the finished All-In-One batch."""

import argparse
import hashlib
import json
import math
import re
from pathlib import Path


def export(batch, evidence, count=187):
    state = json.loads((batch / "state.json").read_bytes())
    done, reused = state["completed"], state["reused"]
    records = {**done, **reused}
    ids = {t["id"] for t in evidence["tracks"] if t["id"] == t["sha256"]}
    if (
        len(ids) != count
        or len(evidence["tracks"]) != count
        or ids != records.keys()
        or done.keys() & reused.keys()
        or state.get("failed")
    ):
        raise ValueError("Batch and frozen library differ")
    bank = {}
    for key, record in records.items():
        if (
            not re.fullmatch("[a-f0-9]{64}", key)
            or record["object"] != f"results/{key}.json"
        ):
            raise ValueError("Invalid result key")
        raw = (batch / record["object"]).read_bytes()
        if hashlib.sha256(raw).hexdigest() != record["sha256"]:
            raise ValueError("Result checksum mismatch")
        row = json.loads(raw)
        if (
            row["source_sha256"] != key
            or row["model"] != "harmonix-all"
            or not row["segments"]
        ):
            raise ValueError("Unexpected source or model")
        end = 0
        spans = []
        for seg in row["segments"]:
            start, stop, label = seg["start"], seg["end"], seg["label"]
            if (
                not start == end < stop
                or not math.isfinite(stop)
                or label
                not in {
                    "start",
                    "end",
                    "intro",
                    "outro",
                    "inst",
                    "solo",
                    "break",
                    "bridge",
                    "verse",
                    "chorus",
                }
            ):
                raise ValueError("Invalid section boundary or label")
            spans.append(dict(start=start, end=stop, label=label))
            end = stop
        if abs(end - row["duration_s"]) > 1:
            raise ValueError("Truncated section coverage")
        bank[key] = spans
    return {"model": "harmonix-all", "tracks": bank}


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    for name in ("batch", "evidence", "output"):
        parser.add_argument(name, type=Path)
    args = parser.parse_args()
    bank = export(args.batch, json.loads(args.evidence.read_bytes()))
    args.output.write_text(json.dumps(bank, sort_keys=True, separators=(",", ":")))
