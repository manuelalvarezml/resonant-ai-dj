# Resonant production

[Actions runs](https://github.com/manuelalvarezml/resonant-ai-dj/actions/workflows/production.yml) show which merged commit passed verification. The GitHub-hosted runner needs no operator computer or long-lived AWS key. AWS finishes a started execution even if the runner disconnects.

## Release path

1. Merge a PR to main after successful checks. The push run of **Resonant checks** triggers **Resonant production** on success. The publisher checks that the merge is still the main tip, verifies its merged PR, and waits for green tests and no failing or pending checks on both revisions. Skipped and neutral checks are allowed. A direct push or a superseded merge cannot initiate a release. A manual run on main uses the same gate.
2. GitHub checks out that SHA with persisted credentials disabled. It packages allowlisted runtime files and locked JS dependencies with install scripts disabled. GitHub's OIDC role is scoped to this repository's immutable subject, main and the reusable publisher. It can only write a fresh inbox object, start the release state machine and poll execution status. It cannot read the library, control the live aliases or retrieve the test logins.
3. The **resonant-release** Standard workflow in us-east-2 acquires a conditional S3 lock, verifies the active deployment and checks the archive digest. It compares with the last verified source, so changes accumulate across skipped releases. The first automated web build adds a commit marker. An unchanged application still gets a production audit. Application code never runs in the controller.
4. Stage immutable app assets, retain private config and hosted-only files, preserve private membership in the API ZIP, and add changed Python source layers to pinned ECR images. Conflicting edits to a hosted file stop staging. The API and workers are published to numbered versions and probed before switching. Worker probes use random nonexistent job IDs. Keep API and worker changes backwards compatible during the short transition. No library upload, analysis, render, job replay, model call or data migration is part of deployment.
5. Save the private journal before switching live aliases and entry files with revision and ETag checks. Wait for CloudFront invalidation. Check every deployed player file and entry point by digest, JavaScript and CSS types, login redirect, anonymous denial, owner session, media HEAD, existing mix prompt access when available, listener denial, signer and live versions. Log out both probes. Only then commit the new receipt.

## Failure and recovery

- A preflight failure leaves the current app in place. After staging, a task error or timeout sends the execution to **Rollback**. Restore changed aliases and exact S3 versions, refresh CloudFront, confirm the restored hashes and aliases, and record the new pointer version IDs. Unreferenced immutable artifacts remain private or unlinked. GitHub reports failure even after successful recovery.
- A concurrent external change is preserved. Recovery attempts the remaining components independently. After retry exhaustion, **RecoveryFailed** leaves the lock in place for inspection. Check the Step Functions execution named `r<run ID>-<attempt>`, its journal at `production/runs/<name>/journal.json` and the controller log group. Check AWS before retrying a cancelled runner. Never stop a running AWS execution to cancel a deployment.
- Resolve the underlying problem before retrying. After an interrupted recovery, an authorized operator can invoke the controller with the same execution name, SHA and digest and phase `rollback`. Verify the receipt, live aliases and entry points. A direct controller invocation with `{"phase":"audit"}` repeats read-only application checks and opens and closes test sessions. Never force-clear another deployment's lock. For a regression found later, revert through a new checked PR.
- The release boundary covers application files in [bundle.py](bundle.py). Changes to the controller, infrastructure, account policy, model or catalog need separate operator review and installation. Runtime base locks, Dockerfile changes, unsafe removals and ambiguous reconciliation fail closed. Review a new runtime baseline when required. Retain prior private artifacts and numbered versions for recovery.

## Installation and rotation

The dedicated CloudFormation stack is separate from the app stacks. Its **GitHub** role cannot modify it. Deploy from a trusted admin session with the existing OIDC provider and versioned buckets.

- Seed once from verified production. The artifact bucket holds the matching source ZIP and private API ZIP. The initial `production/active.json` contains their keys and SHA-256 digests, app ID, asset digests, pointer keys with digests and version IDs, pinned live aliases and images, library ID, signer, key group, probe track hash, Git commit and run. Start `production/lock.json` with JSON null. Keep all of this private and never overwrite the seed on an upgrade.
- Store only the probe account IDs, usernames and passwords under `owner` and `listener` in the encrypted SSM SecureString `/resonant/production/health`. On account rotation update the parameter and repeat the audit. Keep credentials, API responses, signed URLs and deployment receipts out of GitHub.
- Upload `stack.package()` to a new hash-addressed private S3 key. Generate the template with `python3 ops/production/stack.py < private-parameters.json` using the arguments of `template` and the repository's current OIDC subject prefix. Apply the reviewed change set to **resonant-release** with CAPABILITY_IAM when no release is active. Configure Actions secrets **RESONANT_RELEASE_ROLE** from the stack Role output and **RESONANT_RELEASE_BUCKET** from the artifact bucket name. These are identifiers only.
- Test with `python3 -B -m unittest discover -s ops`. Before enabling a new installation run the audit and exercise a rejected checksum against an isolated inbox key. Expect **ReleaseRejected**, an unchanged receipt and an unlocked controller.

## Private catalog promotion

An absent library policy means owner-only. The existing private API membership, app and media signer remain in effect through code rollout. On controller installation create a private JSON null at `production/catalogs/approval.json` once. The GitHub role has no access to this object. Do not reset a pending approval during installation.

After verifying both worker images, the player, the isolated export, object permissions and signed media paths, an operator can bind the private approval to a specific verified receipt. Include `previousRun`, `commit`, `personalReleaseId`, `personalUserId`, `defaultReleaseId`, `manifestSha256` and 100 verified default `tracks` with IDs and hashes. Use a conditional write. Dispatch the production workflow for the same main revision with no code changes. A new merge or a different active run invalidates that approval. Clear the approval after the attempt, including on failure.

The journal carries the immutable default manifest pointer, private library policy, API package and both worker bindings. A failed probe restores all previous versions. A conflict retains the lock. Check the successful receipt and both accounts before announcing availability. Keep the listener probe account free of uploads. A later regression requires a reviewed recovery to the last verified private versions. Never retire the current signer or reenable shared personal access.

## Conflicting hosted player changes

When exact reconciliation fails for a player source module, compare all
three private build inputs before proceeding. A trusted operator may store a
reviewed UTF-8 replacement in the private artifact bucket at the exact key
computed by `build.review_key`. Include the module path as `key`, SHA-256
values for `original`, `hosted` and `updated`, the reviewed `replacement`
and its `sha256`. Require a conditional create and verify the whole build
before promotion. GitHub cannot supply or write these objects. A missing
resolution, changed input or invalid digest stops the deployment. This
mechanism does not cover credentials, configuration, login or backend code.

## Install uploads after catalog acceptance

Preserve the two releases as separate operations. A switch to Default uses
the private approval described above. Include only verified pairs of
previously equivalent personal hashes in `aliases`. Do not put the mapping in
the shared player. Confirm that the active receipt, AWS aliases, hosted build,
private source digest and the green merged revision agree before staging.
If the live build contains changes absent from main, reconcile that work
through its PR and repeat the private staging checks before continuing.

After verifying Default and the private switch, follow the
[trial runbook](../../deploy/uploads/TRIAL.md). Install storage, converter,
grants, cleanup and the independently gated analysis infrastructure. Keep
admission closed. Use a fresh conditional write of the private approval with
`operation` set to `install-uploads`, the active `previousRun`, `commit` and
`defaultReleaseId`, plus the exact retained `uploadBucket` and the converter
output `prepareAlias`. Check the Ohio account, bucket and live alias against
the reviewed stack outputs. The second unchanged-code run binds the
resources to the API and mixer. Clear the approval conditionally after the
attempt. Verify the new receipt and both account probes before opening an
isolated upload. A healthy deployment never starts an analysis or creates a
draft. Reverting a failed activation must leave the original signer intact.
