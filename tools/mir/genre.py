"""Coverage of distinct previously accepted MAEST labels, by source hash."""
from pathlib import Path

from inputs import read, require

REVIEWS = (Path(__file__).resolve().parents[2] /
           "packages/prompt-to-playlist/docs/evaluations/maest-listener-review-2026-09-14.json")


def coverage(features):
    reviews = read(REVIEWS)["reviews"]
    require(len({t["sha256"] for t in reviews}) == len(reviews) == 33, "Review identities")
    counts = {}
    for t in reviews:
        f = features[t["sha256"]]
        head = next(a["values"] for a in f["algorithms"] if a["algorithm_id"] == "genre_maest")
        labels = set(t["accepted_model_labels"])
        require(labels and labels <= set(head["scores"]), "Unknown accepted label")
        for k in (1, 3, 5, 6, 10):
            top = {v["genre"] for v in head["top_10"][:k]}
            row = counts.setdefault(k, dict(total=0, retained=0, complete=0, any=0))
            row["total"] += len(labels)
            row["retained"] += len(top & labels)
            row["complete"] += int(labels <= top)
            row["any"] += int(bool(labels & top))
    return counts


if __name__ == "__main__":
    from inputs import load, write
    write("genre.json", coverage(load()[1]))
