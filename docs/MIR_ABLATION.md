# Which music analysis does Resonant need?

**PIQ-021 · 2 January 2027 · Offline evidence for Resonant 0.9.0 · Base `f138c01`**

Keep direct MuQ text matching, MAEST genre support and Beat This timing. Music2Emo and the shared EffNet stage are the first additions I would keep for creative searches. **No tested reduction has demonstrated equal listening quality.** Keep the 12-stage production contract. The most promising speed experiment is earlier search availability while key and sections finish. Those stages still matter for DJ work.

[Fixed protocol](../tools/mir/PROTOCOL.md) · [Run and evidence guide](../tools/mir/README.md) · [Existing genre judgments](../packages/prompt-to-playlist/docs/evaluations/MAEST_LISTENER_FINDINGS.md)

## Search results

I used the frozen quality catalogs for 100 Default and 187 Personal files, including one repeated artist/title pair on Personal. Every file had three compatible MuQ segments and 128 preference fields. All 22,440 reconstructed Personal description means matched the stored scores within 1e-9. The comparisons used cached text vectors outside the bank of 120. I assigned explicit, equal-weight soft preferences before running the comparisons. Thirty-two development probes selected the candidate. Sixteen held-out scenes and genre requests tested it on each library. The two libraries share the same prompts, and some scenes are related.

**Mean number of shared tracks in the first ten** measures how closely each variant reproduces the full ranker, regardless of order. The last two columns count identical first choices out of 32 and distinct artist names per list. High agreement can preserve a poor choice.

| Evidence available to rank | Default | Personal | Same first | Artists |
|---|---:|---:|---:|---:|
| A · BPM and genre | 2.81 | 3.44 | 5 | 7.78 |
| B · A plus three descriptions | 4.00 | 3.88 | 5 | 6.13 |
| C · A plus five descriptions | 4.19 | 4.75 | 6 | 5.69 |
| D · A plus all 120 | 5.25 | 4.81 | 9 | 5.94 |
| E · A plus direct MuQ | 6.25 | 6.00 | 9 | 6.47 |
| E plus Music2Emo | 7.25 | 7.63 | 15 | 5.91 |
| E plus Music2Emo and EffNet | 8.81 | 8.63 | 22 | 5.31 |
| F · Full requested evidence | 10 | 10 | 32 | 5.25 |

BPM filters and orders results. It does not create a soft relevance score. Ten of the 16 held-out prompts and all 32 development probes lacked a genre objective, so A fell back to ID order on them. Six held-out requests had genre objectives. Omitting genre support from F on those cost 4.33 places per list. Twenty separate eligibility checks covered strict genres, BPM, genre alternatives, exclusions, short pools and empty pools. All passed. Vocal scores are soft preferences in this profile. This experiment did not turn them into guarantees.

**Top descriptions for display, direct similarity for search.** The track's highest three or five cosines can describe something the prompt never mentioned. For each query I centered its text-to-bank similarities and kept the positive weights. I multiplied these by the above-mean portions of the track's retained scores and summed them. I used the existing relative-rank blend. With every other full feature held fixed, replacing direct MuQ with three, five or 120 scores retained 6.09, 6.09 or 7.00 tracks respectively. Even the full bank lost three positions on average. All three representations still need MuQ inference. Median scoring time with vectors already loaded was below 0.4 ms for each representation. This excludes text encoding, catalog validation and network latency.

**The lean candidate missed its target.** I compared all 32 subsets of the five extra stages on top of E. The least costly option meeting nine shared tracks on each development catalog kept Music2Emo and EffNet. It averaged 9.42 in development and **8.72 held out**. It retained 279 of 320 slots, with a low of five shared tracks. The test cases asked for instruments and vocals more frequently. Seven archived hybrid plans from earlier planner versions retained ten on both catalogs because they never requested the three omitted stages. Those plans overlap the scene families here and provide a check on request composition only.

### What each stage changes

Each row removes one source from F and reweights the remaining requested evidence. The conditional column only includes requests that used that source. Counts are prompt-library pairs. An unused model has no effect by design.

| Removed | Shared / 10 overall | When requested | Times requested | What to do |
|---|---:|---:|---:|---|
| Direct MuQ | 6.94 | 6.94 | 32 | Keep the audio vectors |
| Music2Emo | 7.59 | 7.43 | 30 | Keep theme, energy and valence |
| EffNet | 8.16 | 8.03 | 30 | Keep the shared mood, dance and instrument heads |
| PaSST | 9.13 | 8.25 | 16 | Retain for specific instruments |
| MusiCNN | 9.63 | 7.00 | 4 | Keep for now and check actual vocals |
| VGGish | 9.97 | 9.50 | 2 | First candidate for selective execution |

The aggression result is fragile. Only one held-out prompt mentioned aggression, negatively. Two Personal development probes retained only three tracks when VGGish was removed. Across all 48 prompts only six invoked it. Test on-demand coverage for the entire eligible pool before considering removal. The 15 instrument names shared by EffNet and PaSST had just 3.00 and 2.33 tracks in common on average when ranked individually on Default and Personal. A post-hoc fallback using matching EffNet names and dropping aggression reached 9.00 and 9.13 aggregate overlap but fell to four on one request. This is exploratory and needs fresh validation.

## Independent checks

- **Prior listening feedback.** I joined all 33 earlier reviews by exact file hash. MAEST top three, five, six and ten retained 79, 88, 90 and 91 of 91 distinct accepted track-label pairs. Six covered every accepted label on 32 of 33 tracks. Preserve top six and the underlying full scores. These are genre labels previously selected from suggestions. They cannot judge scene fit or rank order. Genre labels and MuQ descriptions are different representations.
- **Editorial fit.** For the four Default genre requests, exact group hits among 40 results were 15, 14, 14, 15, 17 and 18 for A–F. Mean binary nDCG@10 was 0.437, 0.376, 0.372, 0.433, 0.506 and 0.528. Full ranking found eight house, five jazz, four pop and **one techno** group member. Techno had seven editorial positives and every method found only one. Inspect the tags, the seven positives and false positives before changing weights. Categories overlap musically. Four prompts cannot establish a winner.
- **Different artists.** Each Default track retrieved ten tracks from other artists. Four seeds lacked a positive outside their artist. I averaged over the remaining 96 seeds within each of 22 artists, then equally across artists. Binary nDCG@10 was 0.306 for MAEST, 0.251 for MuQ, 0.248 for PaSST, 0.247 for EffNet, 0.217 for five descriptions, 0.212 for 120, 0.178 for three, 0.138 for BPM and 0.105 for random retrieval. The paired 95% artist bootstrap interval for MuQ minus MAEST was −0.157 to +0.035. Treat the ordering as indicative. Profiles use cosine on the stored feature vectors, retaining above-mean scores for bank profiles. Scalar features use absolute distance, BPM on a log scale. Ties receive expected credit.
- **Instrumental metadata.** Comparing each positive flag with each negative flag, MusiCNN instrumental scored AUC 0.510. Inverted EffNet and PaSST voice scored 0.605 and 0.618. Six negative flags conflict with source style text. Excluding those raised AUC to 0.521, 0.648 and 0.664. Audit by ear before making any promise about instrumental-only playback.

## DJ decisions

I sorted by BPM and file ID within each library, then paired adjacent files without replacement. One Personal file was left over. This favors similar tempos. The [current compiler](../src/dj_collection_set_builder/section_mix.py) and [recipe ranker](../src/dj_collection_set_builder/recipe_ranking.py) ran on 143 pairs with no rendering.

| Evidence | Default, 50 pairs | Personal, 93 pairs |
|---|---:|---:|
| Full, beatmatched | 37 | 79 |
| No downbeats, beatmatched | 0 | 0 |
| No sections, plans rejected | 50 | 93 |
| Hidden key, beatmatched | 37 | 79 |
| Hidden key, changed recipe | 5 | 9 |
| Hidden key, changed cue bounds | 0 | 1 |

Downbeats are essential to sync. Section maps are required by this compiler. Duration, integrated loudness and peak evidence support bounds, gain and safety. They remain prerequisites independently of retrieval. No alternate safety policy was tested.

**Key is expensive and consequential.** Among 54 Personal tracks with both historical estimates, Essentia KeyExtractor and SheetSage2 averaged 1.63 and 59.50 seconds. They agreed on 33 Camelot keys. Harmonic compatibility flipped for 273 of 1,431 unordered pairs. Substituting Essentia on 27 adjacent-tempo pairs changed three recipes. Only four of the preselected 20 files had both cached estimates, all selected for disagreement. No new key accuracy, cold-start or cloud timing trial was run. Do not infer correctness from speed or agreement.

## Where the time goes

Seconds below are saved historical wall times. Personal covers 187 files, 181 timed MuQ stages after six reuses. Per-minute values average the individual ratios. The projection multiplies that rate by four. Near-four-minute values use actual files between 210 and 270 seconds, 58 observations or 55 for MuQ. Fixed model startup and excerpt sampling complicate extrapolation. The last column is the separate historical Linux batch mean per successful new stage, including its first persistence step. That run completed 747 new stages and left one key for recovery. Different inputs, concurrency and machines prevent a matched speed comparison.

| Use | Stage | Personal s/min | Projected 4 min | Observed near 4 min | Linux s/stage |
|---|---|---:|---:|---:|---:|
| Mix | Sections | — | — | — | 138.94 |
| Mix | SheetSage2 key | 13.94 | 55.77 | 45.69 | 114.99 |
| Mix | Loudness | 2.15 | 8.61 | 8.76 | 5.15 |
| Mix and filters | Beat This | 1.53 | 6.13 | 6.12 | 10.01 |
| Both | Metadata | 0.09 | 0.36 | 0.34 | 0.65 |
| Search | MAEST | 6.21 | 24.85 | 24.83 | 16.14 |
| Search | MuQ | 4.86 | 19.42 | 18.46 | 15.25 |
| Search | Music2Emo | 3.91 | 15.65 | 15.50 | 26.46 |
| Search | EffNet | 0.95 | 3.81 | 3.74 | 4.19 |
| Specialist | VGGish | 3.02 | 12.07 | 12.23 | 4.86 |
| Specialist | PaSST | 2.49 | 9.97 | 9.86 | 21.00 |
| Specialist | MusiCNN | 0.74 | 2.97 | 2.93 | 2.87 |

On 181 complete timers, dropping all three specialists would remove 24.41 seconds from 162.38 summed stage seconds on average, or 15.0%, excluding structure. The compact raw values for these three stages average about 8.6 KB per track, compared with 58.3 KB for the MuQ stage including scores. Neither measure predicts the time a user waits.

For context, a separate historical CPU run on 174 Personal tracks took 18.74 seconds per audio minute for section analysis, duration weighted. That projects to 74.97 seconds for four minutes. It was a different run from both columns above.

The [queue simulator](../deploy/analysis/timing.py) modeled a cold four-slot worker on the 100 Default durations with no other users. I marked selected stages already complete. Full completion took a modeled 163.1 minutes. Skipping VGGish work saved 2.2 minutes, all three specialists saved 13.2, and already having key and sections saved 110.6. The latter is an upper-bound scenario for prioritizing search. Running those jobs later still consumes compute. The [publication gate](../deploy/analysis/queue.py) currently requires all twelve results. Earlier search would need separate readiness rules and an honest pending state for mixing. No queue, profile, catalog or ranking configuration changed.

## Next decision

Start with the blind pop, dance and beach-instrument comparisons. Record choices before revealing methods. The twelve pairs deliberately isolate disagreements and cannot estimate overall relevance. For promotion, collect graded relevance for pooled candidates across fresh prompts, including aggressive music, vocal presence and instruments. Evaluate listener nDCG@10 separately from artist diversity and hard-filter checks. Check key-sensitive transitions by ear. Preserve the existing full policy until that evidence supports a change.

## Verification and continuation

The offline run reproduced all 96 full-policy top tens and their scores, plus all four archived Default direct-text orders and scores. The six unit checks passed. A separate complete rerun reproduced the deterministic contents of 16 result files after excluding measured durations for ranking, benchmark timings and location-dependent listening references. All 24 source fingerprints in the run manifest matched. An intermediate replay correctly stopped when the script inventory changed during execution. The final manifest covers both added checks. The local listening page passed a disposable browser test of 24 audio selections, playback switching, narrow layout, reveal, persistence and export. No automated vote entered listener evidence.

The private manifest orders each catalog for interpreting the contribution arrays. Reuse it for follow-up analysis. The highest priority unknowns are listener relevance, how often users actually ask for each specialist and the effect of moving DJ-only work off the path to search. Re-evaluate those separately before proposing a profile change.
