"""Offline feature masking with a full-ranking parity check on every case."""
import itertools
import time
from statistics import mean

import numpy as np
from prompt_to_playlist.models import PlaylistQuery, Preference, SemanticQuery
from prompt_to_playlist.ranking import evidence, positive_tags
from prompt_to_playlist.search import search_tracks
from inputs import ACCEPTED, read, require, write
from mixing import EXTRA

GROUPS = dict(house="House & club", techno="Techno & electro", pop="Pop & R&B", jazz="Jazz & funk")
SETS = [s for n in range(6) for s in itertools.combinations(EXTRA, n)]
BASE = ["A", "B", "C", "D", "E", "F"]
BANK = {"B": 3, "C": 5, "D": 120}


def midrank(values):
    diff = values[:, None] - values[None, :]
    return ((diff > 1e-9).sum(1) + .5 * (np.abs(diff) <= 1e-9).sum(1)) / len(values)


def sparse(profiles, k):
    excess = np.maximum(profiles - profiles.mean(1, keepdims=True), 0)
    ix = np.argsort(-profiles, kind="stable")[:, k:]
    np.put_along_axis(excess, ix, 0, axis=1)
    return excess


def bank_scores(profiles, probes, vector, k):
    relevance = probes @ vector
    return sparse(profiles, k) @ np.maximum(relevance - relevance.mean(), 0)


def family(tag):
    if tag == "mood:aggressive":
        return "aggression_vggish"
    return dict(genre="genre", theme="emotion_music2emo", energy="emotion_music2emo",
                valence="emotion_music2emo", mood="semantic", danceability="semantic",
                instrument="semantic", openmic="instrument_passt", vocals="vocal_musicnn")[tag.split(":")[0]]


def mask_name(stages):
    if not stages:
        return "E"
    return "F" if len(stages) == len(EXTRA) else "E+" + "+".join(stages)


def parse(case):
    return PlaylistQuery(genre_scope="taxonomy", preferences=[
        Preference(tag=t.lstrip("-"), direction="decrease" if t.startswith("-") else "increase")
        for t in case["tags"]], semantic=SemanticQuery(description=case["text"],
        encoder_id=case["encoder"], embeddings=[case["embedding"]]))


def components(tracks, query):
    columns = {}
    for pref in query.preferences:
        tag = pref.tag
        values = [evidence(t, tag, "taxonomy")[0] for t in tracks]
        if family(tag) == "genre":
            require(any(v is not None for v in values), tag)
        else:
            require(None not in values, tag)
        columns[tag] = np.array([0 if v is None else v if pref.direction == "increase" else 1-v
                                 for v in values])
    return columns


def combine(columns, stages, semantic=None, genre=True):
    genre_cols = [v for tag, v in columns.items() if family(tag) == "genre" and genre]
    others = [v for tag, v in columns.items() if family(tag) in stages]
    structured = None
    if genre_cols and others:
        structured = .65 * np.mean(genre_cols, 0) + .35 * np.mean(others, 0)
    elif genre_cols or others:
        structured = np.mean(genre_cols or others, 0)
    if semantic is None:
        return structured if structured is not None else np.zeros_like(next(iter(columns.values())))
    return semantic if structured is None else .7 * structured + .3 * semantic


def top(scores, ids):
    return sorted(range(len(ids)), key=lambda i: (-round(float(scores[i]), 6), ids[i]))[:10]


def measure(ix, ref, tracks):
    names = [(tracks[i].artist, tracks[i].title) for i in ix]
    return dict(shared=len(set(ix) & set(ref)), first=int(ix[0] == ref[0]),
                artists=len({name[0] for name in names}), repeats=len(names)-len(set(names)))


def ndcg(binary, available):
    w = 1 / np.log2(np.arange(2, len(binary) + 2))
    return float(np.dot(binary, w) / w[:available].sum())


def controls(x, cases, info):
    """Independent membership check, including short and deliberately empty results."""
    tracks = x["catalog"].tracks
    requests = [dict(required_tags=["genre:"+tag]) for tag in
                ["house", "techno", "jazz", "pop", "electronic", "rock"]]
    requests += [dict(min_bpm=115, max_bpm=130), dict(min_bpm=390),
                 dict(any_tag_groups=[["genre:house", "genre:techno"]], min_bpm=110, max_bpm=145),
                 dict(required_tags=["genre:electronic"], excluded_track_ids=x["ids"][:12])]
    counts = []
    for spec in requests:
        q = parse(cases[0]).model_copy(update=spec)
        ref = search_tracks(x["catalog"], q, x["vocab"])
        pool = []
        for i, t in enumerate(tracks):
            tags = positive_tags(t, "taxonomy")
            if (set(q.required_tags) <= tags and all(tags.intersection(g) for g in q.any_tag_groups)
                    and t.track_id not in q.excluded_track_ids and
                    (q.min_bpm or 0) <= t.bpm.value <= (q.max_bpm or 400)):
                pool.append(i)
        require(set(ref.eligible_track_ids) == {x["ids"][i] for i in pool}, "Constraint violation")
        counts.append(len(pool))
        if pool:
            sub = dict(x, ids=[x["ids"][i] for i in pool],
                       profiles=x["profiles"][pool], audio=x["audio"][pool])
            # Fixed hard filters precede every scorer. Include required genre support.
            columns = components([tracks[i] for i in pool], q)
            for tags in [[t] for t in q.required_tags] + q.any_tag_groups:
                columns[tags[0]] = np.array([max(evidence(tracks[i], tag, "taxonomy")[0] or 0
                                                for tag in tags) for i in pool])
            scores, _ = variants(sub, q, columns)
            for variant, values in scores.items():
                selected = [sub["ids"][i] for i in top(values, sub["ids"])]
                require(len(selected) == min(10, len(pool)) and
                        set(selected) <= set(ref.eligible_track_ids), "Hard filter leak")
                if variant == "F":
                    require(selected == [m.track.track_id for m in ref.matches], "Control parity")
    if info:
        previous = read(ACCEPTED / "playlists.json")
        for label, saved in (("house", "club"), ("jazz", "jazz"), ("techno", "techno"), ("pop", "pop")):
            query = parse(next(q for q in cases if q["name"] == label))
            result = search_tracks(x["catalog"], PlaylistQuery(semantic=query.semantic), x["vocab"])
            require([info[m.track.track_id]["id"] for m in result.matches] == previous[saved]["refs"]
                    and [m.score for m in result.matches] == previous[saved]["scores"], "Archive parity")
    return counts


def variants(x, q, cols):
    vec = np.array(q.semantic.embeddings[0])
    raw = {"E": x["audio"] @ vec}
    raw.update({k: bank_scores(x["profiles"], x["probes"], vec, n) for k, n in BANK.items()})
    rel = {k: midrank(v) for k, v in raw.items()}
    out = {"A": combine(cols, ())}
    for k in BANK:
        out[k] = combine(cols, (), rel[k])
        out["F:"+k] = combine(cols, EXTRA, rel[k])
    for stages in SETS:
        out[mask_name(stages)] = combine(cols, stages, rel["E"])
    out["no_direct"] = combine(cols, EXTRA)
    out["no_genre"] = combine(cols, EXTRA, rel["E"], False)
    return out, raw


def replay(name, x, case, info):
    ids, tracks = x["ids"], x["catalog"].tracks
    q = parse(case)
    start = time.perf_counter()
    ref = search_tracks(x["catalog"], q, x["vocab"])
    elapsed = time.perf_counter() - start
    require(ref.eligible_count == len(ids) and ref.ranking_version == "hybrid-semantic-v1", "Coverage")
    cols = components(tracks, q)
    scores, raw = variants(x, q, cols)
    orders = {k: top(v, ids) for k, v in scores.items()}
    full = orders["F"]
    require([(ids[i], round(float(scores["F"][i]), 6)) for i in full] ==
            [(m.track.track_id, m.score) for m in ref.matches], "Full score parity: " + case["name"])
    results = {}
    for variant, ix in orders.items():
        row = measure(ix, full, tracks)
        row["top"] = [ids[i] for i in ix]
        row["shared_E"] = len(set(ix) & set(orders["E"]))
        row["top_scores"] = [round(float(scores[variant][i]), 6) for i in ix]
        if name == "Default" and case["name"] in GROUPS:
            values = [info[key]["style"] == GROUPS[case["name"]] for key in ids]
            hits = [values[i] for i in ix]
            row.update(hits=sum(hits), ndcg=ndcg(hits, sum(values)), available=sum(values))
        results[variant] = row
    return dict(name=case["name"], split=case["split"], elapsed_s=elapsed,
                no_genre=len(set(scores["A"])) == 1, variants=results,
                contributions={k: v.tolist() for k, v in (cols | raw).items()},
                full_contributions=[[c.model_dump() for c in m.score_contributions] for m in ref.matches])


def summary(rows):
    def avg(v, key):
        return mean(r["variants"][v][key] for r in rows)
    return {v: {key: avg(v, key) for key in ("shared", "first", "artists", "repeats", "shared_E")}
            for v in rows[0]["variants"]}


def choose(dev, costs):
    def cost(s):
        return sum(costs[stage] for stage in s)
    def score(s):
        return mean(d[mask_name(s)]["shared"] for d in dev.values())
    eligible = [s for s in SETS if all(d[mask_name(s)]["shared"] >= 9 for d in dev.values())]
    picks = {"budget": min(eligible, key=cost)}
    for n in (1, 2):
        picks[str(n)] = min((s for s in SETS if len(s) == n), key=lambda s: (-score(s), cost(s)))
    return {k: dict(variant=mask_name(s), score=score(s), added_s=cost(s)) for k, s in picks.items()}


def run(inputs, cases, info, costs):
    results = {}
    for split in ("dev", "test"):
        results[split] = {}
        for name, x in inputs.items():
            rows = [replay(name, x, q, info) for q in cases if q["split"] == split]
            write(name + "-" + split + ".json", rows)
            results[split][name] = summary(rows)
            print(split, name, "parity", len(rows), flush=True)
        if split == "dev":
            results["picks"] = choose(results[split], costs)
            write("selection.json", results["picks"])
    results["controls"] = {n: controls(x, cases, info if n == "Default" else None)
                           for n, x in inputs.items()}
    write("ranking.json", results)


if __name__ == "__main__":
    from inputs import load, load_cases, OUT
    data, _, info, _, bank = load()
    run(data, load_cases(bank), info, read(OUT / "timing.json")["paired"]["optional_mean_s"])
