# Find tracks latency and retry behavior

## 2026-12-15 — Find tracks after a suspended tab

A hosted search completed in 89 seconds. Its browser stopped checking after
roughly nine seconds and recorded a timeout 18 minutes later. The browser
could skip every poll while hidden and end the loop before requesting a final
status. The logs establish a polling gap. They cannot establish which browser
or operating system event caused it.

The updated player polls less often in a background tab, wakes the same loop
when visible or restored, and always checks the job again after a long gap.
A finished result takes priority over the local deadline. A late response
that still reports a running job triggers one fresh check. An unfinished job
retains its ID so the same tab can resume. Only reads are retried for a dropped
connection or expired result link.

A simulated suspension reproduced the previous message and zero downloads.
The updated client returned ten matches with one submission and one verified
download. The previously completed result was restored to the matching
history entry after checking ownership, time, request and result digests,
the exact failed row and its revision. The job was never resubmitted. No
provider key was used. The production worker and ranking logic are unchanged.

Two observed cloud runs on worker 13 took 86–89 seconds from admission to
completion. Translation took 3.3–3.7 seconds, cold prefetch 43–68 seconds and
text inference 4–14 seconds. These small samples do not establish a typical
latency. The player change addresses result delivery after an interruption.
Physical device sleep and resume remain untested.

## What the user saw on December 15, 2026

The repeat click took 1.129 seconds and reported an unconfirmed earlier attempt.
The browser had retained its submission key after losing the connection. The
service resolved the key to the original terminal job. Job counters, request
object timestamps and the account's recorded error agree. That click started
no new AI request. Whether the original attempt incurred a charge remains unknown.

A terminal failure clears the corresponding pending entry. The player now explains
that selecting **Find tracks** again starts a new search which may incur another
charge. A lost acknowledgement keeps the same key. After admission the browser
uses the saved job ID. Never replay the original request or redrive its failure
message. See the [original investigation](FIND_TRACKS_RECOVERY.md).

## Where the wait occurred

The previous successful synthetic jazz search took 272.091 seconds, with one
submission, 50 status reads and a single result download. The worker executed
for 264.299 seconds, with 1.663 seconds of platform initialization and a peak
of 2,357 MB. The job was admitted at 22:33:44 UTC, claimed at 22:33:54, wrote
its text vector at 22:38:10, then wrote the audit and result at 22:38:11–12.

The old worker did not time the provider and text model separately. These
timestamps locate the delay before the vector write. Earlier isolated cloud
measurements showed 16–200 seconds to start text matching and under 0.25 seconds
on a warm model. The likely bottleneck was the first uncached model load. The
exact division of those 264 seconds between operations cannot be recovered.

## Changes and cost

* Hosted search uses a single-sentence CPU implementation of XLM-R and the MuLan
  projection for one pinned manifest. It loads the same float32 weights directly
  using torch and the bundled tokenizer. This avoids importing the training and
  audio code and constructing an initialized model before attaching the weights.
  The tensor layout is checked separately. Other manifests keep the original
  loader. The model, prompt, evidence, ranking weights and audio remain unchanged.
* On a cold Lambda cache miss, at most 24 short parallel reads at a time fetch
  the dense text parameters and native CPU library while torch imports. Each
  chunk is at most 512 KiB. The sparse word table stays memory mapped. These
  are local image reads. A cache hit skips model loading and rewriting the vector.
  Reading a saved vector no longer extends its storage lifetime.
* The worker logs milliseconds for startup, translation, prefetch and text
  inference. Only times and the number of misses are logged. Check the Lambda
  REPORT for total duration and peak memory. There is no extra provider call,
  scheduled warmer, new persistent service, memory increase or concurrency change.
* The browser checks approximately every 1.5 seconds for the first 16 waits
  and about every five seconds after that. This can increase status reads for
  equally long jobs but cuts the time spent waiting for the next poll on short
  ones. It does not change paid submission counts.

## Checks

Two fresh processes per version ran the isolated text handler locally. Each
process encoded two generic descriptions three times with fresh disk caches.
The measurements below exclude the planner, the provider and network transit.

| Version | Cold seconds | Warm seconds | Peak process memory |
| --- | --- | --- | --- |
| Prior release | 13.932, 12.732 | 0.191–0.217 | 1,684–1,690 MiB |
| Updated release | 2.079, 2.072 | 0.154–0.163 | 1,090–1,091 MiB |

The two versions produced identical vector hashes on this machine. Ten varied
sentences and 120 existing musical descriptions also matched exactly. The
serverless suite passed 54 checks with the real local comparison enabled,
including a long sentence and a literal padding token. All 60 frozen planner
cases passed. Two offline worker runs used previously approved synthetic
proposals. The earlier conflict case returned ten tracks in 3.77 seconds.
For the successful test, 4.11 seconds of local work reproduced all ten track
positions and displayed scores from the verified cloud result. Both runs
checked duplicate delivery and vector redaction. These are local measurements
with saved provider responses. They do not measure live end-to-end latency.

Run the local comparison from the DJ project with the frozen package on the
Python path. No provider credential or audio input is required.

```sh
PYTHONPATH=output/serverless-build/fast-search-20261215/packages/prompt-to-playlist/src \
RESONANT_TEXT_TEST_MODELS=packages/prompt-to-playlist/output/semantic-models \
packages/prompt-to-playlist/.venv/bin/python -B -m pytest -q deploy/serverless/tests
```

The player passed 200 tests and 103 module syntax checks. The exact
web release passed 21 focused tests. Forty API and edge tests and both
CloudFormation template checks passed. Live and staged checks covered private
artwork, unauthorized requests, catalog data and an exact 1,024-byte audio
range. All 58 baseline app assets matched before publication. Only
`src/serverless.js` changed in this web release.

## Rollout and limits

The player release is
`1d0f3c52979cfe7b58e075625759e1504b4e9fc0aa9386e81d1ef677f6b55268`.
The existing stack reached `UPDATE_COMPLETE`. API and worker versions are 13,
mix remains 5, the API package is unchanged, and new submissions are enabled.
The worker still uses 3,008 MB and one reserved slot. The live aliases, entry
pointer versions and image digest were checked after switching.

Docker Desktop failed to start on this Mac. An 11,422-byte compressed overlay
on the verified production Linux image added the four reviewed runtime files
and build identity, reusing all 27 existing layers. The scan retained five
critical and 29 high findings in the same OS packages. No new high or critical
finding appeared. Resolve the existing OS findings separately.

The isolated benchmark used the private text-only handler in fresh local
processes. No additional paid search or temporary AWS benchmark was run.
The Linux worker's cold time, its vector hash with the updated implementation
and the live end-to-end latency remain unmeasured. Do not infer a guaranteed
cloud speedup from the local ratios. Use the next authorized request to check
the new phase timings and monitor the on-demand cold start.

Private receipts are in `output/fast-search-20261215/`. The original pair is
recorded in `before.json`, the player-only update in `deployed.json` and the
final pair in `after-runtime.json`. Use the live tuple in
`output/serverless-cloud/active-deployment.json` and the
[paired rollback runbook](../deploy/serverless/RUNBOOK.md). The earlier failure
message remains untouched. Keep private credentials, receipts, signed links and
test fixtures out of public bundles and Git.
