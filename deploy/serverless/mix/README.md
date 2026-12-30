# Section-aware generated mixes

## Tempo changes · Resonant 0.6.0

Release `section_mix.py`, `section_graph.py`, `transition_plan.py`, `worker.py` and `edit_intent.py` together with the API projection, cache changes and player. Retain the pinned FFmpeg, analysis and media versions. The [tempo guide](../../../docs/TEMPO_DYNAMICS.md) supersedes the initial fixed-order and unsynced overlap policy below. Drain the render slot before switching versions. Verify the two decks, legacy playback and editability. Retain both earlier pointers and aliases for rollback.

## Whole-section loops · Resonant 0.4.2

Publish the revised interpreter, worker and transition planner with the API
and player. The timeline allowlist adds first_section, last_section and
exit for whole-section loops. Existing bar-only records retain their old
shape. Preserve stable request keys across releases and use a separate
cache namespace for new numbered edits. Verify an equal-length replacement
has zero packet shift. Never replay an owner prompt as a deployment test.

## Transition edit progress · Resonant 0.4.1

Publish worker.py and transition_render.py together with the mixes.mjs
projection and web player. No route, IAM or media format change is required.
The attempt guard protects each editStage write. Status stays preparing until
the revision is fully published. Only pending edit jobs return a stage.
Queued and starting reflect dispatch and claim. The six subsequent stage
names come directly from the translator, planner, renderer and publisher.
The player polls one authorized job and tolerates missing or skipped stages.
An older API or worker can still finish the job with a generic pending label.

## Transition editor · Resonant 0.4.0

See the [vocabulary, limits and verification](../../../docs/TRANSITION_EDITOR.md).
Install `edit_intent.py` alongside `worker.py` and `transition_plan.py` and
`transition_render.py` alongside the updated `section_graph.py`. Keep the
current FFmpeg build, evidence, section bank and decoder calibration. The
mix role needs read access to the existing bucket's `mixes/*/mix.m4a` and
GetParameter on the existing OpenAI SecureString. Set
`RESONANT_OPENAI_PARAMETER` to its name. No plaintext key goes in the image.
The API overlay updates `aws.mjs`, `core.mjs` and `mixes.mjs`. Keep existing
origin, account, signing, profile and provider configuration. No new route.

Check an authenticated editable mix and older playback-only mix on the
staged API. Verify that an invalid edit creates no job. Publish immutable
assets first. Drain the existing render slot, switch worker and API aliases
together, publish both player pointers and resume admission. Retain the
previous aliases, pointer versions and role policy for rollback. Check
the protected timeline and verification counters on one authorized edit.
Rollback restores both pointers and aliases. Never resubmit to test recovery.

## Initial section mix delivery

This directory supplies the hosted renderer overlay. Use the existing pinned
Resonant audio image with its FFmpeg build, dependencies, evidence and base
render modules. Keep all analysis, release artifacts and account data private.

1. Run `python export_sections.py BATCH_DIR EVIDENCE_JSON SECTIONS_JSON` against the
   finished batch. It verifies checksums and exact membership for 187 sources
   including reused results. Keep the bank in protected storage under
   `/library/sections/<sha256>.json` and set `sectionsUrl` in the private manifest.
2. Package those same bytes as `/opt/resonant/sections.json`. Replace
   `/opt/resonant/worker.py` and add the three `section_*.py` files plus
   `render_timing.py` under `/opt/resonant/src/dj_collection_set_builder/`.
   Preserve the pinned media evidence, source version and checksum gates.
3. Pair the worker with the hosted mix API, including the new cache namespace
   in `mixes.mjs` and the allowlisted timeline projection in `core.mjs`.
   Build the visualization against the same hosted player baseline. Retain
   previous aliases and both old pointer versions for rollback. Check a newly
   generated mix and a legacy mix with a signed test session.

All-In-One estimates section boundaries. Beat This supplies beats and downbeats.
The compiler measures long spans, keeps track order and sets a shared tempo
within 7% of each original tempo in compatible runs. At section starts snapped
to observed downbeats, it checks four-beat bar support and corresponding beat
errors across the entire overlap. The 95th percentile must be within 60 ms and
the maximum within 125 ms. Candidate scores account for trimming, label density,
key compatibility and drift. Loudness trim targets −16 LUFS before mastering.

Try 32 bars first, then 16, then 8. A synchronized transition opens the incoming
mids and highs over 40 ms, exchanges bass at halfway with 120 ms ramps, holds
the outgoing channel until seven eighths, then fades over the last eighth.
If timing cannot be trusted, use an explicitly unsynced EQ overlap of 16 or 8
bars measured at the slower deck tempo. Both the planner and the graph reject
anything below eight bars. A track too short to fit both neighbors fails
explicitly. Existing audio and its original timing remain unchanged.

The visualization uses the measured source BPM and output sample counts to map
each cut back to the source. Old plans keep their original formulas. Cues,
automation and private section labels require authenticated access. The app can
still play if the section bank is temporarily unavailable.

### Private waveform export

Prepare the deck display data before a full static export. Use the same verified
MP3s, evidence, FFmpeg version and Python environment as the mix renderer.
From the project root, run the following with the private paths supplied locally.

```sh
PYTHONPATH=src python packages/web-player/scripts/build-mix-peaks.py \
  "$EVIDENCE_JSON" "$RELEASE/media" output/display-peaks/v1
python packages/web-player/tests/test_mix_peaks.py
```

The exporter verifies source hashes and writes display data only. Each RPK1
file has a 44-byte header with the magic, source SHA-256, unsigned stereo frame
count and signed beat grid correction in samples. Both integers are 32-bit
little-endian. Each group of 100 frames adds three bytes for positive peak,
negative magnitude and RMS with 200 steps per unit amplitude. The last partial
group uses only the remaining samples. Keep these artifacts under the existing
protected library prefix. Version the path and file signature together if the
format changes. The local web service reads the same files by catalog hash.
