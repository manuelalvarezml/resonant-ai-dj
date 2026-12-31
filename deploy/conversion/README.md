# Upload preparation

The authenticated API creates a versioned, private staging object and one
`PREP#<owner>#<uploadId>#<sha256>` record with sort key `META`. It sets
`status=preparing` and an attempt UUID before invoking the `live` alias
asynchronously. Each event contains only `owner`, `uploadId`, `attempt`,
`name`, `versionId`, `bytes` and `sha256`. The three IDs are lowercase UUIDs.
The filename never contributes to a storage key.

The function hashes the exact source version, validates the decoded duration
and keeps valid MP3 bytes unchanged. It converts M4A (AAC or ALAC), FLAC, PCM
WAV and PCM AIFF to MP3 with LAME VBR quality 2, stereo at 44.1 kHz. It stores
title, artist and album where available. The per-file limits are 1 GiB and
400 minutes. Long files can time out. The API enforces any collection limits.

Each verified copy is private. `accepted/<owner>/<uploadId>/<workingHash>.mp3`
is the playback and analysis input. Converted files also keep
`accepted/<owner>/<uploadId>/originals/<sourceHash>`. MP3 originals share
the working copy. A ready record includes exact version IDs, both object
keys, working SHA-256, bytes, seconds and tags. The caller may commit only
after every included file is ready. No object key grants playback by itself.

Cancelled or superseded attempts cannot mark the new attempt ready. A failed
attempt records a sanitized message. A retry uses a fresh attempt UUID.
The API must reconcile expired leases and sweep abandoned, skipped or
cancelled versions in both prefixes, including interrupted copies. Preserve
accepted versions referenced by committed collections.

## Verification and deployment inputs

Run `python3 -m unittest discover -s deploy/conversion -v` with FFmpeg and
FFprobe on the PATH. Encoding tests generate short test tones in temporary
directories. The tests use no credentials, network or user media.

Run `python3 deploy/conversion/package.py /tmp/resonant-prepare.zip` with an
unused destination. The printed base64 digest is the template's `CodeSha256`.
Supply the versioned ZIP location, current state table, private versioned
upload bucket and a reviewed, pinned x86-64 Linux layer containing
`bin/ffmpeg` and `bin/ffprobe` with LAME enabled. Record that layer version
as the conversion profile alongside the deployment receipt. Keep the layer
and Lambda region aligned. Check the same five-format fixtures in a Linux
candidate before activation. A change to the encoder can change the working
hash and must not invalidate an existing verified MP3.

Use the separate `template.json` stack and scope the caller's invoke permission
to its `PrepareAlias` output. The API still owns collection admission, cancellation,
storage cleanup and analysis dispatch. The converter has no playback, model,
account, billing or general bucket listing permissions.
