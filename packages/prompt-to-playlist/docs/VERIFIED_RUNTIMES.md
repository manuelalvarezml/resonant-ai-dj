# Importing precomputed evidence from multiple runtimes

An offline importer can pass a trusted source map for any specialist in
`catalog_from_features(..., estimator_profile="quality", published_specialist_identities=...)`.
Each stage accepts its existing single model identity or a mapping from the
lowercase source SHA-256 to one exact identity. A missing or mismatched binding
retains the existing catalog-wide fallback for that stage. Reject fallback at
import when complete specialist coverage is required.

Before building the map, verify the audio digest, checkpoint checksum, adapter,
weights, runtime versions, sampling policy and compatibility evidence for each
approved platform. Obtain identities from that verified provenance, independently
of the feature rows. Keep the original model IDs on every score. Keep the map in
the trusted import process and never accept it from player requests. This does
not change local cache compatibility, ranking, upload access or model selection.

The planner fingerprint covers estimator_profiles.py. Rebuild the frozen
snapshot with matching code before any future deployment. The existing release
continues to use its paired runtime and snapshot.
