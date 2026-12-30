# Resonant 0.6.2 · Edit a transition

Open **DJ mixes**, expand **Edit transition** under the decks of a completed
section mix and select the pair. **Play transition** starts with four seconds
of context. Choose an example to fill the prompt, or write your own. You can
combine techniques for the same pair. **Apply edit** creates a separate version.
Edit either version again to branch or continue. Download each M4A within seven days.

## Following an edit

**Apply edit** changes to **Editing…**. The original stays playable. A pulsing
outline marks just the selected overlap on the original timeline. The editor
shows both source waveforms for that interval, even if the playhead is elsewhere.
The main waveform highlight appears only where that interval is visible.
Reduced motion keeps the outline and text still.

The player checks the accepted job by ID. The worker reports when it starts
interpreting the prompt, preparing the transition and its sources, rendering
the patch, stitching the packets, verifying the audio and saving the version.
The moving highlight signals activity. Short stages can finish between checks.
A cached edit can go straight to completion.

A dot by **DJ mixes** stays visible while the job runs. Returning to the tab
checks the same job immediately. A reload in the same tab can resume from the
job ID. No prompt is saved for polling. **Cancel edit** targets the new job.
Failure or cancellation keeps the original available.

When **Transition 5 updated** appears for an edit to transition 5, **Hear edit**
starts just before the change. **Compare versions** plays either version from
its own cue, so a change in timing is reflected in the comparison.
The comparison is available while the edit and its immediate parent are both playable.

## Choosing a version

**DJ mixes** opens the newest completed recording for each mix. Use the menu
beside its title to choose **Original** or an earlier edit. The selected version
supplies the decks, playback, download and starting point for another edit.
Returning to the list opens the latest version again. A direct link opens its
specific version. Branches can share an edit number, so the menu includes each
recording’s creation time and marks the newest one **Latest**.

Each version expires seven days after its own submission. The time beside the
duration is local to your device. An edit on day six gets a full week. Older
versions still expire on schedule, which bounds storage without cutting short
a recent edit. Download any versions you want to keep.

New edits carry a server-derived root ID and their immediate parent ID. The
player also follows parent links on older recordings. Titles never decide
membership. A missing or expired version drops out of the menu. The menu
disappears when one version remains.

## Reusing a prompt

Select the edit you want to revisit and choose **View prompt** beside the mix
title. **Copy prompt** copies the text. **Tweak from Edit 3**, for example,
opens the version that Edit 4 actually used, even when another branch has
the same edit number. The editor selects the same transition and fills in
the prompt. Change the wording and press **Apply edit** to try it. Opening
a prompt or draft makes no render request. The existing versions stay intact.
An equivalent engine request can reopen the cached result with its original
wording. The unsent draft lasts only while this editor is open on the page.

The button reads the prompt from the selected recording. It has the same
seven-day lifetime. If the previous recording has expired or is playback
only, the text can still be copied into another editor. The original mix has
no transition prompt. Older edits only retained the input sent to the engine,
which can differ from the text you typed. Those show **Saved engine prompt**.

## Using the numbers

The numbers under the top timeline mark transition midpoints. Track numbers
follow the rendered mix order. Each deck shows the full source track once.
The gray stripes mark unused audio, even within a section. Select a colored
portion or use the menu below the strip to jump to its first included moment.
The deck clock follows the source through tempo changes and loop repeats.

Numbering starts at 1 for the first section in the original excerpt.
Sections entirely outside its cues stay unnumbered. A loop that replaces an
ending preserves the original numbers and disables the skipped sections.
The numbers still match the editor and older prompts.

Try “Change transition 3 to start on the 2nd downbeat of block 2 of the
second song.” The **first song** is leaving and the **second song** is
entering, even when deck B is leaving. “Track 4” means the fourth track in
the whole mix. A unique title or artist in this pair also works.

Typing a transition number selects the pair. Review the resolved cue above
Apply edit. For a cue change, name one numbered block. The editor translates
the requested cue to a bar
and occurrence in the original recording. Start and end markers are
navigation points only. A valid reference can still fail the renderer’s
timing, overlap or beat checks.

## Looping whole sections

Try “Loop sections 3 and 4 of the outgoing track once.” Both sections play
together, then both play together again. The yellow outline stays in one place.
The deck cursor and scrolling waveform return to loop IN. The mix clock,
other deck and faders keep advancing. The counter shows the current pass
and total passes. A repeat adds no new section numbers, even in older edits.

- **Replace the ending** with “Instead of sections 5 and 6 of the outgoing track, repeat sections 3 and 4.” This works when 5 and 6 are all the remaining sections. The final pass ends at loop OUT. The skipped ending remains dimmed and cannot be played from the strip.
- **Set the exit** with “Loop sections 3 and 4 of the outgoing track once. Cue out at the end of section 4 after the second pass.” The cue-out section must be the last section of the loop. The pass count includes the first play. A conflicting section or pass count stops the edit. “Then exit” and “then continue” also work.
- **Leave the exit open** and the outgoing track exits after the last pass if the added passes cover the remaining excerpt. A shorter loop continues from OUT. Incoming loops always continue.
- **Count passes** with “play twice” for two passes total or “repeat twice” for two additional passes. A bare loop request adds one pass. Up to eight additional passes are supported.
- **Restore the ending** with “Remove the loop.” Replacing an existing loop starts from the same source sections.

A numbered range must be continuous and fit the selected transition.
Use “through” for longer ranges. Each end must be within 65 ms of the
calibrated phrase grid and the selected beats must pass the reliability
checks. The player offers a numbered example when the displayed excerpt
has a suitable candidate. Submit a whole-section loop as its own edit.
An ambiguous range is rejected before bar interpretation. Existing saved
audio is unchanged. A fresh request bypasses earlier numbered bar results.
Opening an older revision shows its saved loop. Apply the corrected request
to that revision to create a new version with the old loop replaced.

## Vocabulary

| Technique | Example | Exact behavior |
|---|---|---|
| Whole sections | “Loop sections 3 and 4 of the outgoing track once.” | Repeat a continuous range as one phrase, including ranges longer than eight bars. |
| Bar loop | “On the incoming deck, loop two bars starting at bar 5. Repeat twice.” | Repeat 1, 2, 4 or 8 bars, with 1 to 8 **additional** passes. Both decks are available. |
| Loop from a section | “Loop bars 3 and 4 of the last outgoing chorus once.” | Move that deck's cue to bar 3 of that chorus and repeat the two bars once. |
| Remove loop | “Remove the loop.” | Restore continuous source playback and keep the current cues. |
| Outgoing cue | “Start the blend at bar 5 of the last verse on the outgoing track.” | Set the outgoing source position where the blend begins. The exit follows the blend length. |
| Incoming cue | “Start the incoming track at its second chorus.” | Choose the first bar heard on the incoming track. |
| Blend length | “Blend over 16 bars.” | Choose 8, 16 or 32 bars. Resizing resets the envelope to that length's defaults before applying explicit bass or fade instructions. |
| Bass exchange | “Swap the bass after 4 bars.” | Move the low-band swap at 180 Hz. The 120 ms ramps stay in place. |
| Outgoing fade | “Fade out over the last 2 bars.” | Hold the outgoing level until the final two bars, then fade it out. |

Bars and section occurrences start at one. Choose first, last or an ordinal
when a label repeats. Named occurrences count all source sections, including material cut
from the mix. Numbered blocks count only the original excerpt. With no section name, loop positions count from the
selected deck's original blend cue. A new loop replaces the one on this
transition. A track can have separate loops at its entry and exit.

When playback continues after OUT, extra passes extend the mix. An outgoing
replacement changes duration only by the difference between the added passes
and the omitted ending. Equal-length replacements preserve the next entry.
Incoming repeats delay the subsequent handoff. The overlap retains its stated
length. Move or remove a loop if it would fall outside a resized phrase. A
bass exchange must follow the entry fade and finish by the start of the
outgoing fade. The rhythm and section markers are estimates.

The first release supports verified section mixes from the current library
with more than 15 minutes left before expiry. Earlier recordings remain
playable. An edit uses the same admission limits as creation, including the
single render slot, 10 jobs per day and 100 per month across the service.
A rejected interpretation after admission still uses a slot in that allowance.
A cached identical request returns the existing result.

## How the prompt reaches the engine

The [API](../deploy/serverless/api/mixes.mjs) takes a parent ID, transition
number, resolved prompt, release and idempotency key through the existing mix
route. Updated clients also send the unmodified textarea as `originalPrompt`.
The worker and cache continue to use the resolved prompt.
It verifies ownership and eligibility. It refuses client-supplied track lists,
plans and paths for edits. Each accepted request gets its own job. The
[worker](../deploy/serverless/mix/worker.py) claims it once, rechecks the
parent and resolves the pair from the stored plan. Reconnecting after a
lost response reuses the request key. A failed or uncertain model call is
never automatically replayed.

[The interpreter](../deploy/serverless/mix/edit_intent.py) recognizes complete
example commands and numbered section ranges locally. For other language it supplies one strict function,
`edit_transition`, to the model. Its schema lists the techniques and permits
combinations, ambiguity and unsupported decisions. Only the prompt, transition
ordinal, section labels and current controls are sent. Audio and account
details stay out of the request. The prompt is stored on the private job
under the usual expiry. The model request sets `store` to false. The client
receives a summary of the validated changes. Only an explicit authenticated
`GET /api/mixes/{id}?view=prompt` returns the wording and whether it is original.
This private, non-cacheable read requires an unexpired, completed edit belonging
to the current account and library. The prompt stays out of listing, playback,
status and timeline responses, browser storage, URL fragments and dispatch events.

A direct function fits one worker and one versioned vocabulary. It avoids
running a separate MCP service or making a discovery request for every edit.
Reconsider an MCP adapter if other clients need to discover and invoke these
same tools. Keep validation and audio execution inside Resonant.

## What gets rendered

1. [Compile the change](../src/dj_collection_set_builder/transition_plan.py)
   on a copy of the plan. Preserve membership, order, tempos and other joins.
   Use the measured beat and downbeat evidence for cues and loops. Recheck
   phase drift on moved or resized synchronized blends. Unsynced blends stay
   labeled as such and count blend bars on the slower clock. Enforce source
   bounds, a second of solo space between joins and the one-hour limit.
2. Locate common solo audio on both clocks. The splice covers the union of
   old and new affected source intervals plus 16 AAC frames per side for
   guard audio, rounded outwards to packet boundaries. A moved cue can reveal
   or remove solo material. Only the newly required interval is synthesized.
   Each join keeps its own signed sub-frame duration residual. Re-editing
   replaces that residual. The ideal deck display can differ from encoded
   time by the initial AAC frame and up to 11.61 ms per edited join.
3. Fetch the verified parent M4A and exactly two version-pinned MP3s. Hash
   the files. [The filter graph](../src/dj_collection_set_builder/section_graph.py)
   stretches and trims those two excerpts and inserts sample-counted repeats
   with 5 ms crossfades. It applies the normal EQ, fader and limiter chain.
   Short decoded handles from the parent bridge the splice. The new AAC
   encoder's priming and context packets are discarded.
4. [The splicer](../src/dj_collection_set_builder/transition_render.py) copies
   every earlier and later AAC payload without decoding it for rendering.
   It normalizes historical limiter timestamp jitter, writes contiguous
   fragmented MP4 runs and remuxes with stream copy to a fast-start M4A.
   Input and output file I/O and packet verification scale with set size.
   Audio processing scales with the changed window. No edit path invokes the
   full set renderer, including on failure.
5. Verify packet lengths and payloads with a digest over the expected sequence
   and a separate pass on the finished file. Check sample duration, both
   source hashes and the −1 dBTP gate over the patch and decoded seams.
   Publish under a new signed owner prefix only after verification.
   Original renders keep progressive HLS. Revisions play directly from their
   independent M4A when complete, even after their parent expires.

## Verification

Run `python3 -m unittest discover -s ops` for compiler, model and operations
checks. Run `python -m pytest tests/test_transition_render.py` in the engine
environment with FFmpeg and FFprobe. The integration test generates distinct
tones, detects actual repeats and release by frequency, compares independent
packet hashes before and after each cut and re-edits neighboring joins.
The player and API cases run in the repository checks workflow.

A local FFmpeg 8.0.1 rehearsal used ten synthetic tone sources on a 39:15
timeline. Rendering the baseline took 44.96 s. Repeating the first two
incoming bars once at transition 5 took 2.13 s. It reused 98,854 packets,
replaced 2,577 with 2,736 and added 159 frames (3.69 s). Five successive
edits on a shorter synthetic mix also passed. The browser fixture covered
1190, 390 and 320 pixel layouts. These tests establish mechanics and
packet preservation. Listening on real transitions and physical phone
acceptance remain open.

## Further work

- Investigate residual beat and downbeat errors against listening annotations.
  Compare automatic entry and early exit choices with DJ-selected excerpts.
  Some existing mixes already use trimmed section cues. Test how often a
  shorter passage improves the whole set.
- Expand beyond the current EQ and fader recipe. Give each new technique a
  deterministic implementation and measurable constraints. Compare feasible
  techniques on phrase fit, drift, energy and vocal clashes, then validate
  the ranking with blind A/B listening before enabling automatic selection.
- The editor exposes the vocabulary in this version. Test a blank prompt
  with optional help against visible suggestions. The owner leans toward
  hiding examples to reduce priming and preserve creative language.
- Defer storytelling, set-wide revisions, track swaps, additions and removals.
  They need separate intent, validation and dependency tracking across joins.
