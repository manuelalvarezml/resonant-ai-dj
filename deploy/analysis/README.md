# Private analysis trial

This deployment is separate from the production app publisher. The template
starts with its schedule disabled. No Mac process is part of the runtime.

## Build and rehearsal

1. Run `python3 -B -m unittest discover -s deploy/analysis/tests` at repository
   root. With an explicitly selected reviewed candidate, set
   `RESONANT_DEFAULT_EVIDENCE` to its private directory to check the saved
   stage pins offline. Test malformed jobs and expired leases before deployment.
2. Build with `docker build -f deploy/analysis/Dockerfile .` from repository
   root on a Linux x86-64 BuildKit builder, using the adjacent
   `Dockerfile.dockerignore` allowlist. Check
   the Ubuntu FFmpeg build against the estimator pins. Use the archived
   matching package if the live apt mirror no longer serves it. Keep the CPU
   environments separate. Bake the digest-pinned container and verified
   private model bundle in a dedicated immutable Compute Engine image with
   automatic startup. Mount the bundle read-only at `/opt/resonant/models` with
   `output/{estimator-models,maest-models,semantic-models,semantic-text-cache,supervised-models,top-estimators}`,
   `torch` and `huggingface` caches. Include the exact demixing model and all
   eight harmonix folds. Do not include any audio or existing feature cache.
   Provide container access to the instance metadata identity endpoint. Use a
   fresh scratch directory on the boot disk. Before opening its four slots,
   the agent verifies all five dependency locks, Python and FFmpeg versions,
   estimator identities, the 205-file model inventory, the htdemucs checkpoint
   and all eight harmonix-all folds.
3. Package the dispatcher code as `deploy/analysis/` in a private versioned
   Lambda ZIP, including estimators.json, google-auth with AWS workload
   federation support, requests and the boto3 SDK. Generate CloudFormation
   with `python3 deploy/analysis/stack.py`. Set `StateTable` to the dedicated
   `resonant-uploads` table from the Ohio upload storage stack. Supply the
   versioned private upload and state buckets and pinned ZIP object version.
   The state bucket must retain `analysis/` and `catalogs/` independently
   of short-lived requests. Restrict bucket writes to the intended prefix.
4. Configure Google workload identity federation with a trust condition on the
   exact ControllerRole ARN. Supply its AWS external-account configuration as
   Federation. Do not use service-account keys. Restrict Google permissions to
   quota, billing association and approved image reads, launching and deleting
   labeled trial instances and disks in the isolated subnet, and attaching the
   dedicated worker identity. Do not grant billing changes. WorkerSubject is
   that Google service account's numeric subject, not its email. Bind the AWS
   role to the Google subject and the Broker function audience. It can invoke
   only that broker. No browser endpoint or unrestricted S3 key is needed.
5. Verify the trial still has no paid fallback, record its billing account,
   current credit and expiry, and test the identity exchange before opening
   dispatch. The control item is `UPLOAD#CONTROL / META` with `enabled`,
   `dispatch`, `trialOnly`, `verifiedAt` and `expiry` (Unix seconds), and
   integer `trialCreditsMicros`, `remainingMicros` and `heldMicros` (USD).
   A trusted operator must renew the trial-only and credit verification within
   24 hours. Billing association alone cannot prove available credits. Keep
   dispatch closed if verification is stale or the balance is uncertain.
6. Rehearse with isolated approved inputs before live uploads. Verify the
   native deadline and boot disk deletion, stage compatibility, versioned
   readback, post-write interruption and full coverage. Record observed costs
   and wall times. A billed amount can lag. The controller charges a
   conservative estimate against the cap, not a reconciled provider bill.

## Recovery

Accepted collections enter `ANALYSIS#QUEUE` in the same transaction as their
durable job. A minute tick owns `ANALYSIS#POOL`. A worker claim is bound to
the run, owner, upload generation, versioned source, stage and lease. Its only
temporary object grants are that MP3 and that stage. Do not log grants.
Raw results live at `analysis/<owner>/<mp3-sha>/<profile>/<stage>.json` in
the state bucket. A version and digest are pinned at
`EVIDENCE#<owner>#<mp3-sha> / <stage>#<profile>` after readback. If the
transaction reply is lost, the next claimant reads that object first. Repair
missing replicas or index rows from verified bytes. Never overwrite a
conflicting result or infer it again automatically.

If the original MP3 fails the SheetSage2 interval check, the worker can retry
the same paper preset once under the original timeout. Recovery requires a
positive duration discrepancy between 1 ms and 1 s and an exact float32 PCM
round trip. The original audio stays untouched. The result records the MP3,
decoded sample and temporary WAV hashes in `decoder_evidence`.

To pause, turn off dispatch and leave the watchdog enabled. It drains current
leases, deletes the VM and checks both resources before settlement. Check
`ANALYSIS#CLEANUP#<instance> / META`. Unknown launch outcomes remain held
through the deadline. Two consecutive unhealthy runs block replacement until
the underlying failure and cleanup are reviewed. Do not release the hold or
reset the pool while any resource or unconfirmed launch remains.

## Engine publication

Include `deploy/serverless/export_default.py`, the pinned
`prompt_to_playlist` source package (including JSON vocabularies), and its
Python 3.12 Linux Pydantic dependencies in the Lambda ZIP. The separate
Publisher role reads immutable stage versions and writes private per-account
catalogs. A minute tick reconciles completely verified tracks, up to eight
per collection per pass. The library revision, ready statuses and job progress
move together only after readback. Use the versioned keys in `engineHistory`
when reopening prior jobs. Never deliver raw objects under `catalogs/` by
CloudFront. The authenticated API reads the specific ready display object
after checking its SHA-256. Only the mix role needs version-specific access to
the new bucket's accepted MP3s and the `RESONANT_UPLOAD_BUCKET` variable.
