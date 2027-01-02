"""What-if completion times with the existing pure queue estimator. No dispatch."""
from deploy.analysis.timing import simulate
from inputs import ACCEPTED, DEFAULT, read, sha, write


def estimate(tracks, saved):
    row = dict(pk="simulation", state="queued", job=dict(owner="simulation", tracks=tracks),
               completed={t["sha256"]: list(saved) for t in tracks})
    queue, elapsed = simulate([row], {}, 0)["simulation"]
    return {"first": elapsed(queue[0]), "ten": elapsed(queue[9]), "all": elapsed(queue[-1])}


def forecast():
    manifest = read(ACCEPTED / "complete.json")
    state = DEFAULT / "migration/r02/evidence/state.json"
    tracks = [dict(sha256=t["sha256"], durationMs=round(t["duration_s"]*1000)) for t in manifest["tracks"]]
    scenarios = {"full": [], "without_vggish": ["aggression_vggish"],
                 "without_three": ["vocal_musicnn", "aggression_vggish", "instrument_passt"],
                 "key_cached": ["key_sheetsage2"], "sections_cached": ["allin1"],
                 "key_and_sections_cached": ["key_sheetsage2","allin1"]}
    write("schedule.json", dict(state=sha(state), historical=read(state)["stage_mean_s"],
                                seconds={k:estimate(tracks,v) for k,v in scenarios.items()}))


if __name__ == "__main__":
    forecast()
