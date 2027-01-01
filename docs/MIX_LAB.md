# Mix Lab

In [Mix Lab](https://resonant.lat/index.html#lab), pick the outgoing track on A and the incoming track on B. You can also type “Mix first title with second title” in A. Replace each title with a name from the Library. A unique partial title or artist works. For ambiguous names, choose the recording from the matching rows. With A selected and B empty, B shows nearby tempos first.

Use **Swap** to reverse the tracks. With **Automatic** selected, **Mix tracks** gives you a recommendation and two alternatives. For more control, choose a **Recipe trio** or pick any three individual recipes. Leave a slot on **Auto** to fill it from the ranked recipes. Duplicate manual settings are rejected before submission.

## Compare the recommendations

Choose **Automatic** and select **Mix tracks**. The three buttons show the best match and two alternatives for these tracks in this order. Select one to play or pause it. The first choice includes an explanation based on the track analysis.

**Recipe catalog** sits beside the decks. On smaller screens use the catalog button or the empty **Audition** slot. Choose a new recipe to render one more preview. Keep listening to the original three while it renders. Play it with the fourth button when ready. Another pick replaces that slot. An entry marked **Play** plays an existing button. **Ready** recalls a previously rendered audition for this comparison without another render. **Edit in slot 3** copies the audition into a draft. The original comparison remains in Recent pairs.

**Create mix** scores each transition independently in the final playback order. It uses the same first choice for the same measured transition. A different neighbor can require a shorter phrase or a different tempo, so the measured window can differ from a standalone comparison. The transition menu and decks show which recipe each join uses. Choosing an audition has no effect on automatic selection or earlier recordings.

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

When the grids cannot align, the planner limits simultaneous dry faders to one bar or less. A requested long blend becomes a one-bar equal-power fade and a bass swap becomes a one-beat fade. Timed loops and effects still use each deck’s clock. The results show any changes. Auditions leave the original files and previous recordings unchanged.

## How the recommendation works

The [tempo search](TEMPO_DYNAMICS.md) also checks local phrases when the section boundary misses a stable passage. The [planner](../src/dj_collection_set_builder/mix_lab.py) reuses the section compiler’s tempo bounds, measured timing checks and section cues. It keeps up to five seconds on either side of the common window. Both tracks keep their order. No new inference runs.

The [ranker](../src/dj_collection_set_builder/recipe_ranking.py) scores the ingredients of the [36 named presets](../src/dj_collection_set_builder/recipe_catalog.py). It checks the measured window length, local BPM change, beat drift, section labels, estimated Camelot keys and integrated loudness difference. The scoring weights are engineering choices. The system has no listener preference data or vocal isolation.

- Long aligned instrumental passages and related keys favor layering. More contrast can favor an earlier handoff of a frequency band.
- Busy sections favor short switches. Distant or missing keys can favor a filter sweep. A falling tempo with space at the entrance can favor an echo.
- Without reliable alignment the decks use an eight-bar window on the slower clock and overlap dry channels by at most one bar.
- The first recipe must preserve both solo clocks, the source progression and key lock. The planner checks the beats again before shortening a synced phrase. Recipes that insert loop visits, override tempo or retune a deck remain alternatives in Mix Lab. Full sets retain automatic beatmatching, tempo glides and manual loop edits.
- The next choices favor different fader moves. Catalog order breaks score ties. Manual slots take precedence and the same settings cannot fill two slots.

The full renderer applies the winner's automation to the corresponding channel entrance and exit. Each sweep and send has a separate filter instance. Full sets also apply [passage balancing](TRACK_LOUDNESS.md#dj-mix-balancing), including fixed track trims and equal-power curves on complementary unsynced switches. Separate band exchanges and short switches skip the extra upper-band attenuation. An explicit blend length, bass timing or fade change supersedes the automatic envelope on that transition. Other transitions retain their recipes.

## Delivery

One request covers three verified AAC excerpts. A manual comparison adds three ordered entries to the existing lab request. Each entry is `auto` or the complete set of [tool values](../deploy/serverless/api/lab-recipes.mjs). The API and worker independently validate the vocabulary. The [planner](../src/dj_collection_set_builder/lab_recipes.py) resolves source times and automation. The [effects](../src/dj_collection_set_builder/lab_effects.py) run inside the [render graph](../src/dj_collection_set_builder/section_graph.py) before the existing limiter and AAC checks.

Retries reuse the request key for identical settings. Navigation and reload use reads. Ordered settings are part of the private seven-day cache key. A fresh comparison or full mix uses a new ranked cache key. A retry with an earlier key can recover its original recording. The existing service limits of ten admissions per UTC day and 100 per month also cover comparisons. Each preview has independent playback, outside DJ mix histories and edits.

Deploy the API, worker, graph, new planner and player together. The worker fetches both verified sources once per job and publishes three private M4As for a comparison or one for an audition. A new audition consumes one admission and expires with its parent pair. The API signs playback only when the requested job is complete. Keep the existing IAM policy, seven-day lifecycle and media paths. On rollback restore the previous worker, API and player pointers after draining renders. Existing lab results remain separate.

[Player verification](../packages/web-player/WORK_LOG.md#2027-01-01--mix-lab-recipes) covers editing, playback and navigation. The [integration test](../tests/test_transition_render.py) renders all 36 presets using generated tones. [Signal tests](../tests/test_lab_effects.py) check pitch, filter motion, stereo gating, platter timing and effect tails. These checks establish mechanics. Musical fit and listener preference still need listening tests.
