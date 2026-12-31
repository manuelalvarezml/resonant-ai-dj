"""Use the verified quality catalog even on hosts predating mixed Linux/Mac imports."""
from .catalogs import load_engine


class DefaultPlanner:
    def __init__(self, client, bucket, release, settings, cache="/tmp"):
        from prompt_to_playlist.cloud_catalog import digest
        from prompt_to_playlist.models import Catalog, Vocabulary
        index, document = load_engine(client, bucket, release, "planner", cache)
        quality = document["quality"]
        if (document["schema"] != "resonant/default-planner/1"
                or quality["schema"] != "resonant/private-quality/1"
                or digest(quality) != index["qualitySha256"]):
            raise ValueError("Quality snapshot mismatch")
        self.catalog = Catalog.model_validate(quality["catalog"])
        self.vocabulary = Vocabulary.model_validate(quality["vocabulary"])
        self.items = {item["id"]: item for item in document["items"]}
        self.tracks = {t.track_id: t for t in self.catalog.tracks}
        if (self.items.keys() != index["audio"].keys() or self.items.keys() != self.tracks.keys()
                or len(document["items"]) != len(self.items)
                or any(h != item["sha256"] for h, item in self.items.items())):
            raise ValueError("Planner inventory mismatch")
        self.planner_settings = settings
        self.snapshot_sha256 = index["engines"]["planner"]["sha256"]

    def select(self, tracks, profile="reference"):
        from prompt_to_playlist.feature_catalog import catalog_from_features
        if not tracks or len(tracks) > len(self.items):
            raise ValueError("Invalid library selection")
        ids = [track["id"] for track in tracks]
        if len(set(ids)) != len(ids) or any(t["id"] not in self.items or t["id"] != t["sha256"]
                                            for t in tracks):
            raise ValueError("Track is outside the selected catalog")
        if profile != "quality":
            return catalog_from_features([self.items[h] for h in ids], estimator_profile=profile,
                                         published_specialist_identities={})
        if ids == list(self.tracks):
            return self.catalog.model_copy(deep=True), self.vocabulary.model_copy(deep=True)
        # All 100 sources pass the quality and regression-range gates at export.
        # Keep their exact specialist evidence. Only genre vocabulary depends on
        # candidate order and scope, so derive it from saved genre scores alone.
        scoped = []
        for h in ids:
            item = self.items[h]
            genres = [r for r in item["features"]["algorithms"] if r["algorithm_id"] == "genre_maest"]
            scoped.append(dict(item, features={"algorithms": genres}))
        _, vocabulary = catalog_from_features(scoped, estimator_profile="quality",
                                               published_specialist_identities={})
        warnings = [s.replace(f"{len(self.items)} catalog candidates", f"{len(ids)} catalog candidates")
                    .replace(f"{len(self.items)} candidates", f"{len(ids)} candidates")
                    for s in self.catalog.warnings]
        return self.catalog.model_copy(update={"tracks": [self.tracks[h].model_copy(deep=True) for h in ids],
                                                "warnings": warnings}), vocabulary
