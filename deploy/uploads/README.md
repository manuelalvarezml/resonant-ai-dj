# Private upload cleanup

The upload API inserts an `UPLOAD#PENDING` marker when it creates each draft.
Cleanup reads the dedicated upload table every five minutes. It stays active
when uploads or analysis are paused. It never reads audio or lists the
production media bucket.

An expired draft is cancelled by one guarded transaction. The transaction
checks the owner, upload ID, revision, state, expiry and reservation. It writes
an immutable closure and releases only that draft's held amount. If acceptance
wins, the same cleanup invocation rereads the accepted closure instead.

An accepted closure's `keep` list contains the exact object key and version
for each retained file and manifest. Cleanup never deletes an unversioned
key. It aborts transfers, removes discarded versions under the two private
collection prefixes and clears closed draft metadata. Missing or malformed
closure evidence leaves the work pending. A future run can retry that item
without recharging or releasing a reservation twice.

Subsequent checks run 5, 20 and 90 minutes after the first successful cleanup
pass. The final pass covers a 5-minute browser grant and a conversion event
that could spend up to one hour queued and another 15 minutes in a worker.
Revisit that window if either timeout changes. Keep the scheduled rule
enabled until every outstanding collection has passed its final check.

## Deployment inputs

1. Generate the storage template with `python3 deploy/uploads/storage.py`.
   Provision the dedicated versioned bucket and the `resonant-uploads`
   DynamoDB table in the runtime account in Ohio. Use its `StateTable` output
   for cleanup, conversion and analysis. Wait for active status and confirm
   encryption, point-in-time recovery, deletion protection and TTL. The
   converter's published `PrepareAlias` is a separate input.
2. Run `python3 -m unittest discover -s deploy/uploads -v`. The tests use
   in-memory stores and no cloud credentials.
3. Run `python3 deploy/uploads/sweep.py /tmp/resonant-sweep.zip` with an
   unused destination. Supply its private versioned location to `cleanup.json`
   along with the upload, state and media bucket names, table name, API role
   name and converter alias. Grant the API only upload admission, exact
   version playback and the read paths needed for catalog assembly.
4. Verify a synthetic cancellation and an acceptance with competing versions
   before enabling uploads. Check that the accepted versions remain and the
   cleanup queue drains. Review the Lambda error metric for retained work.

The API policy augments the existing role. It grants no deletes. Its legacy
page reads require a separate server-side check of the stored owner ID.
The cleanup role can delete only specific versions in the dedicated upload
bucket. It has no production media or engine privileges.

### State routing

The upload table uses on-demand billing with no inherited application table
throughput cap. It holds `UPLOAD#`, `COLLECTION#`, `PREP#`, `LIBRARY#`,
`PLAYLISTREV#`, `ANALYSIS#` and `EVIDENCE#` partitions. Only transient rows
that set `ttl` expire. Keep the gate and funding counters in this table.
Separate admission and spending limits still apply. Monitor request units
and throttling during a representative upload and cancellation.

Profiles, playlist edits, session records and existing engine jobs stay in
the original runtime table. A personal playlist edit can touch a profile
row there and its revision guard in the new table in one same-region
transaction. Verify that operation before opening admission. Keep the
runtime's main table unchanged. The `StateBucket` parameter still refers
to the private S3 catalog and analysis bucket.

## Install the private runtime grants and routes separately

`access.json` augments the existing Ohio runtime. It does not update the
distribution, origins, stage, integration, Lambda functions, aliases, roles
or signer. Its inline policies attach to existing execution roles. The API
retains the existing origin-secret check, signed session, account and
library checks, and CSRF enforcement for mutations.

1. In the approved account and profile, generate a private CloudFormation
   parameter file with `python3 deploy/uploads/access.py catalogs`. Capture
   stdout in a file outside the repository with owner-only permissions. The
   helper reads the runtime stack's HTTP API ID or accepts `--api-id` from
   the foundation stack. It follows both the session and playlist routes
   to the same payload-v2 live API alias and checks the auto-deployed stage.
   It also resolves the separate worker roles and bucket names. Never copy
   a full Lambda environment or signed URL into a release receipt.
2. Before promoting Default, review a change set for a dedicated
   `resonant-catalog-access` stack in `us-east-2` using `access.json`,
   the generated parameters and `CAPABILITY_NAMED_IAM`. Check that only
   the two read policies are added. PlaylistIQ needs the index and planner
   JSON. DJMix needs the index and DJ JSON, and must HEAD and download the
   exact version of each Default MP3. Review any pre-existing grants too.
   Verify both engine bindings can resolve the state bucket and an isolated
   synthetic request succeeds before routing user traffic.
3. Prepare storage, conversion, admission, cleanup and analysis independently.
   Keep admission paused. Generate fresh parameters with
   `python3 deploy/uploads/access.py uploads`. Confirm the upload bucket
   matches the retained versioned storage stack output. Update the **same**
   access stack with a reviewed change set. Expect one read policy for exact
   accepted MP3 versions and five routes. Verify the existing Lambda invoke
   permission covers these routes. No wildcard proxy is required. Confirm
   the candidate API has the bucket and conversion alias and the mix worker
   has the upload and state buckets before testing playback.
4. Check `GET` and `POST /api/uploads`, `GET /api/personal`,
   `GET /api/personal/page-0.json` and `GET /api/personal/media/{hash}`
   through the hosted origin. Verify authentication denial on all five.
   Test wrong-account and wrong-library requests, playback and seek using
   two isolated accounts, and confirm a cancelled draft has no playable
   version. Check that warm engine invocations cannot reuse another
   account's tracks. Enable admission only after the checks pass.

For a pause, disable new admissions and leave the routes, grants and cleanup
in place. Reverting to the catalogs-only parameters would also disable
playback of already accepted uploads. The lookup rejects this downgrade
when it detects installed routes.

### Browser origin checks

* Inspect the effective response headers on the custom domain and the app's
  HTML directives. With a custom CSP, retain same-origin API and media
  access and allow only the exact HTTPS regional upload bucket origin
  (`https://<upload-bucket>.s3.us-east-2.amazonaws.com`) in `connect-src`
  and `media-src`. Retain the exact state bucket origin in `connect-src`
  for private playlist result retrieval. Check local `blob:` audio previews
  when a media policy is present. Review a restrictive `default-src` if
  either directive is omitted. Do not add a wildcard S3 exception.
* The upload bucket's only allowed browser origin is `https://resonant.lat`.
  Test preflight and checksum-bound PUT, then playback GET with a byte
  range and a 206 response. A different host must fail the CORS check.
  Check that unsigned reads fail. Validate the existing state bucket's GET
  CORS rule separately. Keep the upload bucket private and outside CloudFront.
* Verify the existing `/api/*` behavior passes GET, POST, query parameters,
  Origin, cookies and the CSRF, user and library headers with caching
  disabled. Confirm the origin secret is set at the edge. Do not attach the
  storage bucket as an origin or replace the live distribution from an
  older template. Any required custom CSP change needs its own review.
