# Mix Lab

In [Mix Lab](https://resonant.lat/index.html#lab), pick the outgoing track on A and the incoming track on B. You can also type “Mix first title with second title” in A. Replace each title with a name from the Library. A unique partial title or artist works. For ambiguous names, choose the recording from the matching rows. With A selected and B empty, B shows nearby tempos first.

Use **Swap** to reverse the tracks. With **Automatic** selected, **Mix tracks** gives you a recommendation and two alternatives. For more control, choose a **Recipe trio** or pick any three individual recipes. Leave a slot on **Auto** to fill it from the ranked styles. Duplicate manual settings are rejected before submission.

## Build a comparison

Try **Loop blends** to hear a loop on A, on B or on both decks. Open **Tools** on one slot, change **Tempo** to **Follow B** and switch **Send** to **Dub echo**. The slot becomes **Custom**. **Done** closes its controls. Only **Mix tracks** submits the three versions. Select a result to play or pause it. **Edit recipes** reopens the settings for the active slot. **Recent pairs** restores the previous comparison and its ingredients for seven days.

Each slot starts from the same measured pair. **From start** plays the whole excerpt. Quick previews start four seconds before the fader moves or earlier to include a loop. **Jump to switch** starts three seconds before the bass exchange on long blends. The decks show original key and waveform, playback tempo, loop visits, EQ and fader automation. The waveform follows the source clock during a one-beat platter effect.

| Recipe trio | First | Second | Third |
| --- | --- | --- | --- |
| Essentials | Bass swap | Long blend | Crossfade |
| Quick switches | Quick cut | One beat | Fade through |
| Tempo | Hold A | Meet B | Vinyl ride |
| Three-band EQ | Highs first | Mid exchange | Soft swap |
| Loop blends | Loop out | Loop in | Double loop |
| Beat rolls | Stutter cut | Beat build | Two-step |
| Filter sweeps | Low sweep | High sweep | Radio dial |
| Delay | Echo out | Dotted exit | Dub throw |
| Space | Room cut | Hall wash | Stereo throw |
| Rhythm | Gate out | Chopped loop | Pumping blend |
| Turntablism | Backspin | Brake stop | Baby scratch |
| Pitch shifts | Lift off | Slow burn | Reverse drop |

## Tools

| Control | What changes |
| --- | --- |
| Window, cue A and cue B | Use the full phrase or request 8, 16 or 32 bars. Advance either measured cue by 1, 2, 4 or 8 bars within that phrase. The planner rechecks the shortened window and keeps at least eight bars. |
| Tempo | Use the common clock, follow one deck, shift the common target by 4% or request 60–200 BPM in whole steps. The planner limits stretch to 7% per deck and checks measured drift. A message explains adjustments. |
| Pitch on each deck | Key lock preserves pitch while stretching. Vinyl speed links pitch to speed. Shift by one or two semitones in either direction to transpose independently. |
| Trim on each deck | Adjust the loudness correction from −6 to +3 dB in steps. Total gain stays between −24 and +6 dB. |
| Loop on each deck | A repeats into the switch. B repeats from the entrance or switch. Half-beat, one-beat and two-beat rolls play 9, 5 and 3 passes respectively. One or two bars play twice. Extra passes replace later material within the excerpt. |
| Faders and bass | Bass swap, gradual layering, linear or equal-power crossfade, one-beat fade, 80 ms cut or a dip to silence on the dry channels. Shift bass early or late. Short switches and dips move both faders with the bass. |
| EQ and filters | Classic EQ separates bass at 180 Hz. Three-band EQ adds a 2.5 kHz crossover and trades highs or mids first. Each deck can sweep a high-pass, low-pass or band-pass filter over four beats. |
| Rhythm and color on A | Apply a beat gate, half-beat chop, pumping envelope or stereo pan. Combine it with phaser, flanger, chorus or bit reduction around the switch. |
| Platter on A | Reverse, brake, backspin or scratch one beat, then return to the running track. These are programmed gestures. |
| Send on A | Throw two beats into beat, half-beat, dotted, filtered dub or stereo ping-pong echo, or room or hall reverb. The return can ring across the dry cut. |

When the grids cannot align, the planner limits simultaneous dry faders to one bar or less. A requested long blend becomes a one-bar equal-power fade and a bass swap becomes a one-beat fade. Timed loops and effects still use each deck’s clock. The results show any changes. The original files and full DJ mixes stay unchanged.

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

One request covers three verified AAC excerpts. A manual comparison adds three ordered entries to the existing lab request. Each entry is `auto` or the complete set of [tool values](../deploy/serverless/api/lab-recipes.mjs). The API and worker independently validate the vocabulary. The [planner](../src/dj_collection_set_builder/lab_recipes.py) resolves source times and automation. The [effects](../src/dj_collection_set_builder/lab_effects.py) run inside the [render graph](../src/dj_collection_set_builder/section_graph.py) before the existing limiter and AAC checks.

Retries reuse the request key for identical settings. Navigation and reload use reads. Ordered settings are part of the private seven-day cache key. All-auto requests retain the old key. The existing service limits of ten admissions per UTC day and 100 per month also cover comparisons. Each preview has independent playback, outside DJ mix histories and edits.

Deploy the API, worker, graph, new planner and player together. The worker fetches both verified sources once and publishes three private M4As. The API signs playback only when the set is complete. Keep the existing IAM policy, seven-day lifecycle and media paths. On rollback restore the previous worker, API and player pointers after draining renders. Existing lab results remain separate.

[Player verification](../packages/web-player/WORK_LOG.md#2027-01-01--mix-lab-recipes) covers editing, playback and navigation. The [integration test](../tests/test_transition_render.py) renders all 36 presets using generated tones. [Signal tests](../tests/test_lab_effects.py) check pitch, filter motion, stereo gating, platter timing and effect tails. These checks establish mechanics. Musical fit and listener preference still need listening tests.
