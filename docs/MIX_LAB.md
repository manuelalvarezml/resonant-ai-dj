# Mix Lab

In [Mix Lab](https://resonant.lat/index.html#lab), pick the outgoing track on A and the incoming track on B. You can also type “Mix first title with second title” in A. Replace each title with a name from the Library. A unique partial title or artist works. For ambiguous names, choose the recording from the matching rows. With A selected and B empty, B shows nearby tempos first.

Use **Swap** to reverse the order before selecting **Mix tracks**. Press the recommended style or either alternative to play it. Tap again to pause. All three versions use the same source cues. Quick transitions open four seconds before the fader moves. **From start** plays the whole excerpt. For longer blends, **Jump to switch** starts three seconds before the bass exchange. The DJ decks show the source waveforms, sections, tempo and channel automation. You can still see a waveform while its fader is closed.

## How the recommendation works

The [tempo search](TEMPO_DYNAMICS.md) also checks local phrases when the section boundary misses a stable passage. The [planner](../src/dj_collection_set_builder/mix_lab.py) reuses the section compiler’s tempo bounds, measured timing checks and section cues. It keeps up to five seconds on either side of the common window. Both tracks keep their order. No new inference runs.

| Estimated fit | First choice | Other previews |
| --- | --- | --- |
| No common tempo within 7% of each original | Fade through silence | Quick cut, crossfade |
| Unreliable phase alignment | One-bar crossfade | Fade through silence, quick cut |
| Both sections potentially dense | 80 ms quick cut | Crossfade, fade through silence |
| Distant or missing keys | Crossfade | Quick cut, bass swap |
| Two lighter sections with related keys and at least 16 aligned bars, 95th percentile timing difference at most 35 ms | Long blend | Bass swap, crossfade |
| Remaining synchronized pairs | Bass swap | Crossfade, quick cut |

The first matching row wins. Unsynced previews use eight bars on the slower clock with at most one bar of simultaneous channel gain. Section labels provide a rough estimate of density. Listener preference and vocal clashes remain unmeasured.

## Delivery

One request covers three verified AAC excerpts. The client sends the selected IDs, title, release ID, request key and lab flag. The server chooses the timing and techniques. Retries of an unconfirmed submission reuse the key. Navigation and reload use reads. Completed pairs are cached per account, order and release for the remainder of seven days. The existing service limits of ten admissions per UTC day and 100 per month also cover comparisons. Each preview has independent playback, outside DJ mix histories and edits.

Deploy the API, worker, graph, new planner and player together. The worker fetches both verified sources once and publishes three private M4As. The API signs playback only when the set is complete. Keep the existing IAM policy, seven-day lifecycle and media paths. On rollback restore the previous worker, API and player pointers after draining renders. Existing lab results remain separate.

[Player checks](../packages/web-player/WORK_LOG.md#2026-12-29--mix-lab) cover selection, previews and navigation.
