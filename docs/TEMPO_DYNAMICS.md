# DJ tempo changes and beat matching

Resonant 0.6.0 tries to match every transition. Two tracks can share a BPM and still sound out of time. The planner checks the measured beat positions as well as speed.

## What changed

The previous compiler chose one speed for each run of compatible tracks. Across a run boundary, it skipped the beat check entirely. Inside a run, checking only the nearest downbeat at a section start missed steady phrases in performances with tempo drift. Both failures could leave two independent rhythms audible for much of a 16-bar overlap.

The [planner](../src/dj_collection_set_builder/section_mix.py) now checks each candidate pair independently. For example, 100, 112 and 125 BPM can share 106 BPM at the first transition and 118.5 at the second. The middle track gradually speeds up between the two. A single shared tempo remains an option when all tracks fit.

1. Look for 32, 16 or 8 bars at section starts. If necessary, fit a local tempo from consecutive measured beats starting at a detected downbeat. Verify beat and bar support across the phrase. Neither the fit nor the ramp modifies the stored analysis.
2. Prefer phrases whose 95th percentile timing difference is within 30 ms and maximum within 80 ms. Keep the existing outer limits of 60 and 125 ms. Timing and tempo are estimates. A close pitch or genre match cannot stand in for timing evidence.
3. Keep a working order. When needed, search paths through all selected tracks, minimizing unsynced transitions, gaps outside the stretch range, then squared log tempo changes. Break ties by displacement from the playlist. For equal counts, change order only when an unresolved tempo gap remains and travel falls by more than 20%. Short excerpts can move to an end when there is insufficient solo time. Mix Lab keeps A then B. The saved playlist stays intact.
4. Hold the rate constant during each blend. Reserve a second on each side of a solo ramp for edits. Limit playback speed to 93–107% and peak planned change to 0.5 percentage points per second. Retry with shorter phrases when needed. If no safe layout fits, fail before rendering.
5. For an unmatched pair, use a common tempo where possible, otherwise the closest safe speeds. Crossfade for one bar within a longer cue window, report the reason and label the decks unsynced. Never claim phase lock from BPM alone.

## Render and playback

The [FFmpeg graph](../src/dj_collection_set_builder/section_graph.py) uses the integral of a smoothstep rate curve. A symmetric glide covers the source span in twice the span divided by the sum of the endpoint rates. Each pitch-preserving interval has its own sample boundaries. Adjacent intervals use 80 ms of warm-up audio and 30 ms crossfades. Move cuts away from measured beats where possible. The crossover and limiter run continuously. HLS and the M4A still share one AAC encode.

The [decks](../packages/web-player/src/mix-timeline.js) use the continuous curve for source position, peaks, beat ticks, seeks and current BPM. It approximates the short render intervals. An edit uses the steady exit clock of the left track and entry clock of the right track. A patch crossing a ramp is rejected to preserve the rest of the recording. Original recordings, legacy constant-rate plans and old request keys remain valid. Fresh requests bypass the old audio cache.

## Verification and limits

Run the dependency-free planner checks with `python3 -m unittest discover -s ops`. With the audio environment and FFmpeg installed, run `python -m pytest tests/test_transition_render.py`. The tests use generated pulses and tones to measure pitch, beat timing and continuity in both ramp directions. The web tests cover synchronized clocks, waveforms, loop visits and section seeks. The API tests cover private projection and request recovery.

In the regression case, one of nine transitions originally passed. Six had separate clocks and two lacked reliable phase alignment at the chosen sections. All nine new transitions passed the grid checks. Shorter excerpts can be a substantial tradeoff. A synthetic rendering of the same estimated grids produced 411 measured pulse pairs in the main parts of the overlaps. The overall 95th percentile gap was 40.5 ms and the maximum was 59.6 ms. Three subsequent loop edits passed AAC packet checks. Musical quality still needs listening with the original tracks. Storytelling and changes to music discovery are outside this revision.
