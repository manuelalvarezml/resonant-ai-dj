"""Versioned Personal catalog, with optional existing owner tracks kept in place."""
from .catalogs import personal_engine


class PersonalPlanner:
    def __init__(self, objects, job, policy, legacy, cache="/tmp"):
        index, self.uploads = personal_engine(objects.client, objects.bucket, job["releaseId"],
                                               job["owner"], "planner", cache)
        self.models = index["models"]
        self.snapshot_sha256 = index["engines"]["planner"]["sha256"]
        self.planner_settings = legacy.planner_settings
        self.legacy = legacy if job["owner"] == policy.owner else None
        if self.legacy and self.uploads.keys() & self.legacy.items.keys():
            raise ValueError("Duplicate source in Personal")

    def select(self, tracks, profile="reference"):
        from prompt_to_playlist.feature_catalog import catalog_from_features
        selected = []
        new, old, seen = [], [], set()
        for t in tracks or []:
            h = t["id"]
            if h in seen or t["sha256"] != h:
                raise ValueError("Invalid private track")
            seen.add(h)
            if h in self.uploads:
                new.append(self.uploads[h])
                selected.append(self.uploads[h])
            elif self.legacy and h in self.legacy.items:
                old.append(t)
                selected.append(self.legacy.items[h])
            else:
                raise ValueError("Track outside the selected account")
        if not selected:
            raise ValueError("Empty private selection")
        if not new:
            return self.legacy.select(old, profile)
        if not old or profile != "quality":
            return catalog_from_features(selected, estimator_profile=profile,
                                         published_specialist_identities=self.models)
        # Older hosted planner images accept one specialist identity per stage.
        # Resolve each trusted cohort separately, then retain the scope-wide
        # vocabulary, Music2Emo gates and ranking of the combined selection.
        catalog, vocabulary = catalog_from_features(selected, estimator_profile=profile,
                                                    published_specialist_identities={})
        incoming, _ = catalog_from_features(new, estimator_profile=profile,
                                            published_specialist_identities=self.models)
        original, _ = self.legacy.select(old, profile)
        cohorts = {t.track_id: t for c in (original, incoming) for t in c.tracks}
        for stage in ("vocal_musicnn", "aggression_vggish", "instrument_passt"):
            if any(any(w.startswith(stage + " selected uniformly") for w in c.warnings) is False
                   for c in (original, incoming)):
                continue
            for track in catalog.tracks:
                for tag, evidence in cohorts[track.track_id].preference_scores.items():
                    if ((stage == "vocal_musicnn" and tag in ("vocals:vocal", "vocals:instrumental"))
                            or (stage == "aggression_vggish" and tag == "mood:aggressive")
                            or (stage == "instrument_passt" and tag.startswith("openmic:"))):
                        track.preference_scores[tag] = evidence
            catalog.warnings = [w for w in catalog.warnings if not w.startswith(stage + " coverage")]
            catalog.warnings.append(f"{stage} selected uniformly for {len(selected)} candidates using verified source identities.")
        return catalog, vocabulary
