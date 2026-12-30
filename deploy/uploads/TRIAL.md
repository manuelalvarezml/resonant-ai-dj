# Resonant library release and upload trial

Release shared music first. Enable uploads separately. A merged PR deploys
code through the [production workflow](../../ops/production/README.md).
It does not approve a catalog, grant cloud access or enable spending.

## Default and Personal

1. After each reviewed merge, verify the green production run, active receipt
   and resource versions before continuing. Install the reviewed controller
   separately while the owner-only policy is still in force. Keep all existing
   owner tracks, account IDs, duplicate mappings, playlists and jobs in place.
   Do not copy personal data to a public assembly or a test account.
2. In the private operator environment run the exporter with the saved
   evidence directory, an unused outside-repository destination and the
   verified runtime state bucket. Set the package source on PYTHONPATH.

   ```sh
   PYTHONPATH=packages/prompt-to-playlist/src python3 -B deploy/serverless/export_default.py \
     --evidence "$EVIDENCE" --output "$CANDIDATE" --state-bucket "$STATE_BUCKET"
   ```

   Require the 60 electronic and 40 other selections, dated CC0 records,
   notices, 100 source hashes and all 1,200 results. Recheck the names and
   provenance of any questioned rights before expanding distribution.
   Compare the exact 100 IDs with the private membership. Stop on overlap.
   Supply RESONANT_DEFAULT_EXPORT and RESONANT_DEFAULT_EVIDENCE to the private
   serverless tests. A new export reuses the complete saved evidence.
3. Stage only the 109 entries in the private upload plan. The media bucket
   gets `library/catalogs/<release>/` with 100 MP3s, four pages, sections and
   current.json. The private state bucket gets `catalogs/<release>/` with
   index.json, planner.json and dj.json. Require a matching source digest and
   length before a conditional create, then verify the stored SHA-256 and
   size for every version. Stop on any mismatch. Never upload the plan,
   credentials, catalog membership, aliases or reviewed replacements to media.
   Preserve the existing personal root and validate the [access stack](README.md).
4. Exercise owner, fresh listener, returning listener and anonymous requests.
   Check root and deep links, profile state, logout, previous job IDs,
   parent edits, covers, ranges, mix segments and browser caches. Alternate
   warm engines across catalogs. Reuse frozen prompts for house, techno,
   pop and jazz. Check structural cues, tempo and beat matching, labeled
   fallbacks, full decode and seeking on electronic and mixed sets. Do not
   replay an old user job. No audio inference belongs in these tests.
5. Follow the operator approval procedure for the same verified commit.
   Confirm Default opens with 100 sources and that only the verified owner
   sees the original Personal catalog. Validate both desktop and phone,
   session refresh, two tabs, queue reset, saved playlists and job recovery.
   Keep uploads closed until all subsequent checks pass.

## Private upload rehearsal

Install the [retained storage and cleanup](README.md), the
[conversion worker](../conversion/README.md), the upload routes and the
[private controller and worker](../analysis/README.md). Review change sets
and the deployed Linux image digest. No audio belongs in a worker image.
Test the five formats on the pinned Linux layer. The album cover is optional.
Allow local blob images where CSP is active. The cover route uses the
authenticated page integration and serves a checksum-verified JPEG.
The two tables share a region. Keep account, profile, job and mix state on
the original table. Uploads, revisions, analysis, controls and cleanup use
the dedicated table. Test a cross-table conditional playlist edit.

Complete the separate installation approval. In the dedicated table set
`pk=UPLOAD#CONTROL` and `sk=META` using conditional writes. Start with
`enabled`, `dispatch` and `publish` false, `audience` set to `paused` and
zero holds. Never replace a live ledger with a fresh balance.

| Control | Effect |
| --- | --- |
| enabled | Master permission for new transfers and compute. Leave cleanup running even when false. |
| audience | A single approved test account UUID, then `trial` for all admitted accounts. Use `paused` to deny new transfers and acceptances while funded analysis continues. |
| dispatch | Disable to stop new leases and VM creation. Let current leases finish within the deadline. Keep the watchdog on until VM and disk absence are verified. |
| publish | Enables verified Personal revisions. The final transaction checks this flag again. A pause preserves playback and all saved results. |
| trialOnly, verifiedAt, expiry | Require verified trial-only billing, Unix timestamps in seconds, verification less than 24 hours old and a future expiry. Recheck the reported January 26, 2027 deadline before activation. No billing upgrade. |
| trialCreditsMicros, remainingMicros, heldMicros | Integer USD millionths. Confirm available trial credit covers the ledger. Start at most at 30,000,000 less the reserved overhead for builds, image storage and rehearsal. Hold capacity before transfer and VM creation. Never replenish spent credit. |

Enable the schedule and test dispatch with the single UUID first. Verify
unrelated accounts cannot start uploads. A 24-hour draft expires and
cleanup releases held credit. Only one draft can be active per account.
A short-term safeguard permits up to 300 distinct file transfers or 18 GiB
of source starts per account over the last 90 minutes plus the current
five-minute interval. Resuming parts does not count again. Conversion has
three attempts per file. This protects temporary storage during cleanup.
Accepted music remains limited to 100 new tracks, 400 minutes and 6 GiB
of audio per account. The 187 owner entries and Default use no new slots.

Run a bounded rehearsal using only approved input. Cancel after 30 of 100,
interrupt a multipart transfer, retry or skip errors, test a lost acceptance
response and check the final cleanup pass. Verify a cancelled draft creates
no tracks, playlists or analysis. Test a nested re-import with manual
renames, removals, tags and order preserved. Check the displayed UTC-derived
upload date on another device. Check playable pending tracks and engine
exclusion until all 12 results are compatible. Stop after a durable write,
resume, and confirm the stage is restored without inference. Test
simultaneous accounts, an idle shutdown, a native deadline and credit
exhaustion. Confirm playback, playlists and existing jobs still work during
a pause. Only then set the audience to trial, within the ten-account limit.

## Runtime and evidence

A complete accepted collection can wake one CPU-only c4d-standard-16 in
us-central1-a. Four slots share pending work fairly. There is no minimum
batch size. Checkpoints are independent of VM lifetime. A native delete
deadline is at most five hours. The controller reserves $0.04 plus $0.00025
per second including three minutes of cleanup and charges an estimate only
after VM and disk absence. Cloud invoices can lag. Stop admissions if any
credit, exchange-rate or provider overhead remains uncertain. AWS conversion,
storage and transfer are separate costs.

| Four-minute tracks | Typical analysis after acceptance | Estimated VM, disk and IP |
| --- | --- | --- |
| 10 | 21 min | $0.28 |
| 50 | 1 h 24 min | $1.09 |
| 100 | 2 h 43 min | $2.11 |
| 200 across accounts | 5 h 26 min | $4.20 |

These are simulated costs and durations based on the earlier CPU run.
They exclude transfer, conversion and competing work. User forecasts change
with observed duration, queue position, starts, retries and remaining stages.
Use the read-only operator report with private account configuration.

```sh
python3 -B deploy/uploads/report.py --target "$PRIVATE_TARGET" \
  --analysis-stack "$STACK" --gcp-project "$PROJECT"
```

Without both optional provider arguments the live resource counts remain
unknown. Retain a private copy at acceptance, after the first publication and
after final cleanup. Check first track, first ten and completion by collection
size. Compare median absolute error, late predictions, measured sample size,
retries and interval coverage. Aim for 80% coverage. Widen estimates if actual
times regularly fall outside them. Compare posted billing with the estimated
ledger separately. At the full 60 GiB allowance, audio storage alone models
about $1.38 per month at the Ohio planning rate of $0.023/GiB-month.

## AWS comparison remains a separate experiment

Do not start it as part of this release. After separate approval of up to
$2, use an isolated AWS Batch Fargate x86-64 task in Ohio with 4 vCPUs and
16 GiB. Use one slot, the same pinned CPU model bundle, ten authorized
inputs and the same artifact contracts. Replace only the credential and
dispatch adapter. Interrupt after a verified write and compare all 120 stage
identities, retries, quality, startup, first usable tracks, storage, billed
cost and cleanup. Do not connect it to the production queue. Lambda handles
short API, conversion, watchdog and publication work. A single analysis
stage may take 30 minutes and a collection can take hours. No GPU is
required for the tested model policy. Keep uploads paused if trial funds
expire before a replacement operating budget and deployment are approved.
