"""Independent metadata diagnostics, with no learned weights or listener claims."""
from collections import defaultdict
from statistics import mean

import numpy as np

from inputs import require, write
from rank import family, ndcg, sparse
from mixing import EXTRA


def cosine(x):
    norms = np.linalg.norm(x, axis=1, keepdims=True)
    unit = x / np.where(norms > 0, norms, 1)
    return unit @ unit.T


def metrics(ids, artists, labels, sim):
    by_artist = defaultdict(list)
    skipped = 0
    for i, seed in enumerate(artists):
        pool = [j for j, artist in enumerate(artists) if seed != artist]
        total = sum(labels[i] == labels[j] for j in pool)
        if not total:
            skipped += 1
            continue
        # Average over all permutations within score ties, including the tenth slot.
        if sim is None:
            hits = [total / len(pool)] * 10
        else:
            groups = defaultdict(list)
            for j in pool:
                groups[round(float(sim[i, j]), 10)].append(labels[j] == labels[i])
            hits = []
            for score in sorted(groups, reverse=True):
                group = groups[score]
                hits.extend([mean(group)] * len(group))
                if len(hits) >= 10:
                    break
            hits = hits[:10]
        by_artist[seed].append([mean(hits), ndcg(hits, total)])
    rows = np.array([np.mean(a, axis=0) for a in by_artist.values()])
    return dict(seeds=len(ids)-skipped, artists=len(rows), p10=float(rows[:, 0].mean()),
                ndcg=float(rows[:, 1].mean()), artist_ndcg=rows[:, 1].tolist())


def auc(scores, labels):
    pos = np.array(scores)[np.array(labels)]
    neg = np.array(scores)[~np.array(labels)]
    diff = pos[:, None] - neg[None, :]
    return float(np.mean((diff > 0) + .5 * (diff == 0)))


def proxies(x, info, labels):
    tracks, ids = x["catalog"].tracks, x["ids"]
    group = [info[key]["style"] for key in ids]
    artist = [t.artist for t in tracks]
    tags = sorted({e.tag for t in tracks for e in t.tags})
    g = np.zeros((len(ids), len(tags)))
    for i, t in enumerate(tracks):
        for e in t.tags:
            g[i, tags.index(e.tag)] = max(e.confidence, g[i, tags.index(e.tag)])
    bpm = np.log([t.bpm.value for t in tracks])
    profiles = x["profiles"]
    families = dict(random=None, bpm=-np.abs(bpm[:, None]-bpm[None, :]), maest=cosine(g),
                    muq=cosine(x["audio"]), top3=cosine(sparse(profiles, 3)),
                    top5=cosine(sparse(profiles, 5)), bank120=cosine(sparse(profiles, 120)))
    for stage in EXTRA:
        keys = sorted(k for k in tracks[0].preference_scores if family(k) == stage)
        vec = np.array([[t.preference_scores[k].value for k in keys] for t in tracks])
        families[stage] = cosine(vec) if len(keys) > 1 else -np.abs(vec - vec.T)
    report = {name: metrics(ids, artist, group, values) for name, values in families.items()}
    # Paired bootstrap resamples seed artists, conditional on this fixed candidate pool.
    y = np.array(report["muq"]["artist_ndcg"])
    draws = np.random.default_rng(2101).integers(0, len(y), size=(5000, len(y)))
    for r in report.values():
        diff = y - r.pop("artist_ndcg")
        r["muq_minus_method_interval"] = np.percentile(diff[draws].mean(1), [2.5,97.5]).tolist()
    rows = [labels[info[key]["id"]] for key in ids]
    flags = [r["source_instrumental"] == "Yes" for r in rows]
    keep = [i for i, r in enumerate(rows) if flags[i] or "instrumental" not in r["source_style_tags"].lower()]
    require({r["source_instrumental"] for r in rows} == {"Yes", "No"}, "Instrumental flags")
    voice = dict(positive=sum(flags), conflicts=len(ids)-len(keep))
    for tag in ("vocals:instrumental", "instrument:voice", "openmic:voice"):
        values = [t.preference_scores[tag].value * (1 if tag == "vocals:instrumental" else -1)
                  for t in tracks]
        voice[tag] = dict(auc=auc(values, flags),
                          filtered_auc=auc([values[i] for i in keep], [flags[i] for i in keep]))
    return dict(neighbors=report, instrumental=voice)


if __name__ == "__main__":
    from inputs import load
    data, _, info, labels, _ = load()
    write("proxies.json", proxies(data["Default"], info, labels))
