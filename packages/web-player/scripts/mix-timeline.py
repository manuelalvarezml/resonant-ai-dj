"""Project a saved plan, or recover timing for a legacy local job. Never decode or render audio."""
import json
import sys
from pathlib import Path

root = Path(__file__).resolve().parents[3] / "output"
job = json.load(sys.stdin)
directory = root / "playlist-mixes" / job["id"]
try:
    plan = json.loads((directory / "timing-plan.json").read_text())
except FileNotFoundError:
    from dj_collection_set_builder.playlist_mix import compile_playlist

    evidence = json.loads((root / "mix-evidence/evidence.json").read_text())
    plan = compile_playlist(evidence, job["trackIds"], mode=job.get("mode", "adaptive"))["plan"]

if [s["track_id"] for s in plan["segments"]] != job["trackIds"]:
    raise ValueError("Track order changed")
duration = plan["estimated_duration_s"]
if abs(duration - job["duration_s"]) > 0.08:
    raise ValueError("Render duration changed")
if job["status"] == "complete":
    verified = json.loads((directory / "verification.json").read_text())
    if abs(duration - verified["planned_duration_s"]) > 0.000001:
        raise ValueError("Saved timing does not match")

fields = ("track_id", "start_s", "end_s", "start_downbeat_index", "end_downbeat_index",
          "target_bpm", "gain_db")
print(json.dumps({
    "duration": duration,
    "segments": [{k: s.get(k) for k in fields} for s in plan["segments"]],
    "transitions": [{k: t.get(k) for k in ("style", "duration_bars", "handoff_fade_s")}
                    for t in plan["transitions"]],
}))
