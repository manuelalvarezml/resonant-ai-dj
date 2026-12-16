# Find tracks recovery

## Incident on December 15, 2026

The hosted account recorded two failed attempts around 14:06 and 14:07 Lima. One
timed out after 75.65 seconds and the second lost connectivity after 2.50 seconds.
Chrome later showed a DNS error. Reloading restored the hosted form. A separate
local tab had zero analyzed tracks and correctly disabled the button.

AWS admitted one job for 186 distinct recordings. It reached the provider-start
marker, stopped ten seconds later and produced neither an audit nor a result.
The invocation used 493 of 3,008 MB. Version 11 suppressed the exception. Its
terminal status was `outcome_unknown`. That status alone cannot establish a
provider charge or the exact original exception. Do not replay the job or
redrive its failure-queue message.

The owner authorized two **new** short production tests. A similar synthetic
jazz request returned HTTP 200 and a complete structured response containing
opposing inferred directions for the same mood. The frozen compiler threw
`Conflicting preference directions require clarification`. An offline replay of
that same response failed before the fix and returned 10 of 34 eligible recordings
afterward. The recovered query kept jazz mandatory. The offline replay omitted
the text encoder, so its ordering is not a live quality assessment.

## What changed

- The hosted translator checks the original response with the pinned planner.
  On its specific conflict error, it drops both opposing inferences or keeps
  the explicit preference over a contradictory inference. Two explicit opposing
  wishes require clarification. After three answers they are unsupported.
  Invalid source quotes, unknown requirements, unavailable evidence and hard
  filters retain the existing validation rules. This makes no second model call.
- The service revalidates the resolved plan before searching. The final translation
  keeps the original proposal, resolved plan, applied query, warnings and updated
  instruction digest. The suffix is `-english-mix-v3`. The worker records bounded
  failure labels for stage and category without logging prompts, keys, raw provider
  responses or exception text. Durable claim and uncertain-charge semantics remain.
- The hosted player backs off on temporary session, status and result read failures.
  It rechecks job status for a fresh signed URL after expiry and still enforces
  the exact result origin and checksum. Once admitted, a manual resume in the
  same tab reuses the stored job ID for identical inputs. An unconfirmed POST
  retains its original key. No automatic fresh paid request follows a failure.
  A failed history entry reports the error separately from zero matches.
- A local-only hint explains how to use an empty library and links to the hosted
  form. It copies no music or prompt. The local desktop planner is separate.

## Validation and operation

The player suite passed 198 tests with loopback enabled. The sandbox initially
blocked four listening sockets. All 103 JavaScript modules passed syntax checks.
The exact web candidate passed 19 focused tests. The frozen planner retained
60/60 parity cases and the serverless Python suite passed 51 tests. The runtime
CloudFormation template passed lint. Regression tests cover dropped polls, timeouts,
a gateway outage, expired links, reload, authorization, terminal failures, safe
history display, contradictory suggestions, explicit quotes and one-attempt handling.

Docker Desktop failed to start locally. The verified production Linux/amd64 image
was extended by one compressed 8,728-byte layer with only `runtime/english.py`,
`runtime/worker.py` and the build identity. All 26 base layer digests, model and
planner hashes, dependency files, architecture, entrypoint and command are unchanged.
The compact source context is `output/serverless-build/find-tracks-20261215`.
No local Linux container run was possible. The December 15 ECR scan found 5 critical
(Perl) and 29 high findings in unchanged OS packages. The older October 13 scan
listed 5 critical and 13 high. The two scans used different vulnerability databases.
Review OS updates separately with the full image verification procedure.

Keep operational receipts private in `output/find-tracks-20261215/`. Use
`output/serverless-cloud/active-deployment.json` for live version identities and
`before.json` in the incident folder for the previous app, functions, and pointer
versions. For rollback follow the [serverless runbook](../deploy/serverless/RUNBOOK.md).
Pause search admissions, drain outstanding jobs, restore the paired runtime and
versioned pointers, verify, then reopen admissions. Never replay uncertain jobs.

## Live verification

The existing AWS runtime reached `UPDATE_COMPLETE`. API and worker aliases
are both 12. The API ZIP is unchanged. Mix stays on 5, with its original digest.
A read timed out during deployment verification. The first check also incorrectly
expected the idle mix function to be active. Readback confirmed the two active
search functions, their image/code and runtime revision, and the unchanged idle
mix alias. Search admissions were restored and verified.

The web release is `44690c27c7a21f0cd336e6119b83d257050ef299792373d1bf7f277ed763b7cd`.
All 58 original app files matched S3 before applying the three reviewed changes.
Only the new app assets and two entry pointers were published. CloudFront refresh
completed. Staged and live checks verified private artwork, catalog, 1,024-byte
audio range, unauthorized access denial, and 14 live app/entry files. Chrome showed
the revised failure text, the original prompt ready on the hosted form, and
the cloud link in the empty local view.

The second approved test used the deployed player transport with an isolated
test account against resonant.lat. One POST, 50 status reads and one signed
download returned 10 of 34 eligible recordings in **272.091 seconds** with
`hybrid-semantic-v1`. The test checked the digest, required jazz tag, library
membership and playback button markup. It did not play a full song. The first
cold request was slow. No warm latency or device performance conclusion follows.
Both approved test searches are used. Additional checks can run offline.

Forty API and edge tests also passed. A separate full worker simulation with
the captured synthetic proposal verified one provider call, ignored duplicate
delivery, original proposal retention in the audit, and browser vector redaction.
The implementation is under `deploy/serverless/runtime/` and
`packages/web-player/src/`. The incident fixtures and operational scripts remain
outside the public app bundle and Git.
