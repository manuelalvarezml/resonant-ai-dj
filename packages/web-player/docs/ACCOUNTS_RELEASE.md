# Individual accounts and spectrum preference — 2026-10-06

Owner requested implementation, live publication, Git push, a test account and a reset of prior shared listening/history data. This supersedes the shared-password/profile design for the hosted edition. Local analysis remains separate.

## Behavior

Email + username + password signup; sign in by case-insensitive email or username. Usernames accept 3–24 letters/numbers/underscores. Passwords accept 12–128 characters and use salted scrypt (N=131072, r=8, p=1, 64-byte output). Native password-manager autocomplete is enabled; the application never stores plaintext passwords in browser storage. Secure HttpOnly SameSite cookies remember sessions for 30 days, while private media cookies renew daily. Old shared sessions are rejected.

Each account has private likes, playlists, listening statistics, prompt history and explanation snapshots. Jobs belong to the account, allowing reconnection from another session for the same account. All testers share the unchanged 187 MP3s (186 distinct recordings), analysis and existing mix. New accounts start empty. A transaction reserves unique email and username identities. Signup cannot choose roles or provider identities. Ten accounts is the small-trial safety cap; the initial target remains about five testers. Current daily/monthly PlaylistIQ cost caps and worker concurrency remain global.

Account identity is resolved before loading private state. Browser caches/outboxes, preferences, review notebooks and pending jobs are scoped by account. The hosted edition purges the legacy shared cache and never imports it. Logout clears hosted private caches and alerts other tabs; server requests verify the expected account as well as CSRF. Older tabs cannot synchronize shared-profile data into a new account. Account identity API failure now blocks initial app boot instead of opening possibly stale private state.

Google Identity Services button, server JWT verification and explicit account linking are implemented. Signatures, issuer, audience, expiration, verified email and one-use browser-bound nonce are checked using `jose`. Email matches never silently link accounts: an existing password user must sign in and explicitly link the matching Google account in Account settings. New Google users can supply a username on the signup form; otherwise they receive a stable `dj_…` username. Google activation still needs a web OAuth client ID with the production JavaScript origins authorized. No client secret is required by this ID-token flow. The UI reports Google as unavailable until configured. Real Google-provider acceptance remains pending.

Email/password registration does not verify mailbox ownership or send email. Email is an account identifier; no automatic account recovery is offered in this bounded private trial. Lost access requires owner assistance. This is not a claim of production-scale identity readiness.

## Animation

Full spectrum animation is the default, including on devices with Reduce Motion enabled. Account → Spectrum animation can select Follow device Reduce Motion (5 fps). The setting is device-local and applies only to the spectrum; sheet motion still respects the OS. The earlier frame-budget and cached-grain optimization remains: recorded/native visualization targets 30 fps and history advances at 20 Hz. The recording-derived source is still 10 Hz with interpolation. Device performance can constrain actual FPS; physical iPhone 12 confirmation remains pending.

## Analytics and privacy

Existing measured listening progress produces per-account seconds, starts, qualified plays, completions and early skips. Seeks/background inactivity are not counted as listened time. Product telemetry batches allowlisted event types, app-view names, control identifiers, timestamps and a pseudonymous session reference. It does not capture input values, prompt text, playlist names, DOM text, URLs/query strings, passwords, keystrokes, IP addresses or unrelated browsing activity. Authentication throttling uses a salted IP hash with a short TTL, separately from analytics.

A disclosure appears at signup and in Account. Only a persisted owner role can request `/api/admin/analytics`. The dashboard shows global and per-user totals, feature counts and recent click/navigation sequences; private playlist/prompt contents are not returned. Detailed events expire after 90 days and are filtered out immediately when beyond retention, independently of DynamoDB TTL cleanup. The dashboard labels its latest-1,000-event sample per user; it is not an exhaustive all-time click count. Listening totals and saved private content persist. Product events are best-effort and bounded (100 queued on device, 20 per batch, 300 batches per account/day); they are not a billing-grade audit log.

## Migration / operations

`deploy/serverless/api/manage-accounts.mjs` provisions accounts after an exact AWS account guard and writes generated credentials only into ignored mode-0600 files under `output/accounts/`. Owner defaults to username `manuel` and the existing deployment alert email; the separate test login is `tester`. Never put credentials into Git, public docs or logs.

`deploy/serverless/reset-legacy-profile.py` privately archives pre-account profile rows, sessions and request/result/audit objects before removing their live references. It preserves library, analysis, model caches, cost counters and new account namespaces. Historical S3 versions remain recoverable; this is a live reset, not a secure-erasure claim. Profile reset must not be followed by an unguarded rollback to the old shared-profile API once individual users exist.

The refresh helper stages immutable assets, keeps login changes until publication, records previous login/pointer versions and invalidates `/login/*` together with entry pointers. The music release and worker image remain unchanged. Google client configuration uses private `AUTH#CONFIG`; there is no application secret in frontend code.

## Verification / release state

Pre-publication: 173 web tests, 31 API tests, syntax and build pass. Isolated Chrome at 390×844 with Reduce Motion enabled verified login, signup, logout, account switching, full-animation default/override and owner/listener dashboard visibility, with zero browser exceptions. Google token rejection tests are local cryptographic fixtures, not a live Google login. AWS and Git publication receipts are appended after rollout.

References: [Google ID token verification](https://developers.google.com/identity/gsi/web/guides/verify-google-id-token), [Google web client setup](https://developers.google.com/identity/gsi/web/guides/get-google-api-clientid), [OWASP password storage](https://cheatsheetseries.owasp.org/cheatsheets/Password_Storage_Cheat_Sheet.html).

## Published and reset

Live on https://resonant.lat/; runtime UPDATE_COMPLETE, API/worker aliases **6/6**, PlaylistIQ admissions enabled with the unchanged cost caps. App ID `b2493783bb8847f5ce96c9d1e361296b31243536657601eb6341c0e81e509df4`. Final API ZIP SHA-256 `16eb55ad8a5c7338008ebc9ee4a37176f3d988d2317a839adffbd901054c052f`. No music uploads or model calls.

Live HTTP checks passed: fresh profiles, same-ID cross-account save isolation, same-account cross-session persistence, owner-only aggregate analytics, account binding/CSRF, event ingestion, 1,024-byte audio range, protected native spectra and logout. Real public signup starts empty and ignores caller-supplied owner/provider fields; its temporary account was removed. Isolated live Chrome at 320px verified email login, full spectrum setting under Reduce Motion, hidden owner controls for a listener and logout with zero browser exceptions.

First live analytics read failed because DynamoDB rejects an empty sort-key predicate. The corrected whole-partition query was verified against real AWS, deployed as version 6 and regression-tested at the SDK boundary. Final checks: **173 web / 32 API / 5 infrastructure**. Physical iPhone FPS, email delivery/recovery and live Google sign-in are not claimed.

Reset archived **332 legacy rows and 12 prior job objects** privately. After live checks, temporary playlists/events/sessions were cleared again. Strongly consistent readback confirms exactly **two accounts**, empty profile and event partitions for each, and admissions enabled. Credentials are in ignored `output/accounts/manuel.json` and `output/accounts/tester.json` (mode 0600), never in Git. Owner email came from the pre-existing alert configuration.

Private release folders: `output/web-refresh/accounts-live/` and `output/web-refresh/accounts-query-fix/`; HTTP/browser/signup/final-state receipts are in `output/accounts/`. Prior API version 4 uses shared state and is not a safe automatic rollback after this migration; prefer the isolated account API or a forward fix.

Google continuation: create a Google OAuth **Web application** client with JavaScript origins `https://resonant.lat` and optionally `https://dl3pumk9rpbun.cloudfront.net`. Store its public ID as `{"googleClientId":"…apps.googleusercontent.com"}` in a private local config, then use `manage-accounts.mjs google` against the guarded deployment table. The button enables from server configuration without another app deployment. Real sign-in/linking on Safari and Chrome is the remaining acceptance step.

## 2026-12-28 · Google sign-in and listener activation

This update supersedes the original signup, recovery and analytics descriptions above. Continue with Google handles both first visits and returns on resonant.lat. A new listener has an automatically assigned random username. Email signup asks for email and password only. Existing usernames continue to work. Password reset by email remains available when the mail service is ready. Sessions still require explicit sign-in from the login page. The ten-account cap includes the owner and test accounts.

Google uses the web client for the exact HTTPS origin, with a popup callback and no client secret in the app. Use the public client ID in AUTH#CONFIG. No additional Google API permissions are requested. The immutable Google subject identifies a returning account. A matching email alone never joins accounts. Sign in with the existing password, then choose **Account → Link Google** with the same email. Google-only users sign back in with Google. Failed verification prompts a new challenge. The actual reset form does not load the Google script.

**Account → Testing analytics** is available only to the owner. Start with successful sign-ins over submitted attempts by method, then review how many listeners reach a qualified play, use PlaylistIQ, keep a playlist and return. Compare counts before comparing rates in this small trial.

- Server-side counters cover today and the previous six UTC days. Daily rows expire after the reporting window. They contain counts by method and outcome only. Rate-limited attempts, recovery, abandoned forms and dismissed provider popups are outside the denominator. Owner and test logins also count. Counter writes are best effort.
- Signup method is saved once on the account index. Linking Google later leaves the original method intact. Earlier accounts stay unclassified. Listener groups exclude the owner and include test listeners. Playback and requests are cumulative, playlists reflect current state and these actions can occur in any order.
- Return activity means retained events on at least two UTC dates in the last seven days. The latest 1,000 events per account can undercount activity. It does not establish day-seven retention. No Google profile details, credentials, email addresses, raw prompts or playlist names are added to the analytics response.
- Run the API tests and deploy/serverless/tests/login.browser.cjs. Signed fixture tokens and a simulated client exercise first use, replay, expiry, conflicts, linking and email fallback. A real consent and return visit require a Google account.

See [Google web setup](https://developers.google.com/identity/gsi/web/guides/get-google-api-clientid) and [the basic sign-in exception in Google’s audience guide](https://support.google.com/cloud/answer/15549945).

## 2026-12-28 · Passwordless email and the sign-in funnel

This section supersedes the earlier password signup and measurement descriptions. Google and email codes share the opening screen. Existing password access, username login, recovery and explicit Google linking remain available. A new password signup also requires email verification. Verification signs existing accounts in without changing their password, role, Google subject or original signup method. A new email creates a listener only after successful verification. The ten-account limit remains.

The login endpoint handles request-code and verify-code using the same origin and throttling rules as password access. Package funnel.mjs alongside the other API modules. Use the existing verified SES sender and its current permissions. Send only on a user request. No additional Google permissions or analytics provider are needed.

- The six-digit code expires after ten minutes and allows five wrong guesses. A random HttpOnly browser challenge and a keyed digest bind it to one mailbox and browser. Conditional writes enforce single use, including concurrent verification. Sending a replacement invalidates the previous code. The browser accepts leading zeros, paste and one-time-code autofill.
- Allow one send per minute, six per UTC hour per normalized mailbox, and 100 per UTC day across this private trial. The existing per-source login throttle also applies. Re-requesting in the same browser during cooldown resumes the outstanding challenge. A successful SES response means accepted for sending. Actual inbox delivery can differ.
- No codes or passwords enter telemetry or persistent browser storage. The login page discloses first-party measurement. There is no cross-site identifier.

### Reading Account → Testing analytics

The funnel begins when the sign-in page requests configuration. One opaque cookie groups reloads for up to 30 minutes and clears on sign-in. Recovery and account settings configuration requests do not count. Daily counters count a first submission and first successful authentication once per visit. Provider dismissals before the credential callback have no submission. People already signed in bypass this page. Test and owner visits can affect these entry counts.

New listener accounts attributed to these visits start a separate 30-UTC-date cohort. A first song requires positive observed progress in a saved listen operation. Rendered mixes and zero-second starts are excluded. A playlist must be newly saved after the play, including one created from PlaylistIQ. A later deletion leaves that creation milestone intact. A return requires a subsequent player visit after playlist creation and at least 24 hours after signup. An app open or resuming after 30 minutes hidden emits a visit. Separate any-order counts show listeners who take a different path.

Day 1–7 retention uses a return between 24 and 192 hours after signup. The denominator includes only accounts with eight full days of observation. All times use server receipt, so offline synchronization and batching can delay measured playback. The dashboard excludes expired cohorts independently of physical TTL cleanup. Measurement is best effort. Existing accounts keep their original activity history and are never backfilled as new signups.

For verification run the API suite including tests/funnel.test.mjs, the web profile tests and deploy/serverless/tests/login.browser.cjs. The simulated clock covers a midnight boundary, duplicate visits, incorrect step order, retention eligibility and expiry.
