# MIR feature ablation · PIQ-021

Read the [findings](../../docs/MIR_ABLATION.md) and [frozen protocol](PROTOCOL.md) first. The code uses the two private, previously approved release snapshots and the separately saved cases. A public checkout supports the small tests. It contains no listening media, catalogs or private query text.

## Reproduction

Use the root Python environment with NumPy, Pydantic and the engine dependencies. Run from the repository root. Set `P` to the original project directory containing the frozen first-release planner, feature files, archived section maps, timing sample and PlaylistIQ text caches. Set `L` to the Default library directory holding the verified migration, cohort and local listening files. The verified run used Python 3.12.10 and NumPy 2.5.2.

```sh
export PYTHONPATH="$PWD:$PWD/src:$PWD/packages/prompt-to-playlist/src"
P="$PWD" L="$PWD" OUT="$PWD/output" python3 tools/mir/test_mir.py

# With authorized local evidence, set P and L as described above.
umask 077
export OUT="$(mktemp -d "$P/output/mir-replay.XXXXXXXX")"
cp "$P/output/mir-20270102/cases.txt" "$OUT/cases.txt"
"$P/.venv/bin/python" tools/mir/run.py
```

Use a new output directory. The local cases file has 32 dev lines followed by 16 test lines. Each has a split, stable alias, unique cache filename prefix and soft tags separated by spaces. A leading minus decreases the preference. The prompts, prefix mapping and analysis identities stay private. The selection uses only development scores. Keep related requests together when collecting a new, independently labeled set. The four archived direct queries also run separately with their original scoring.

## Evidence map

| File | What it records |
|---|---|
| `manifest.json` | Input, code and result digests, exact text cache hashes, ordered track IDs, names, versions and query specifications. Compare across runs before interpreting a difference. |
| `Default-dev.json`, `Personal-dev.json`, `Default-test.json`, `Personal-test.json` | For each query, all 41 variants, ordered top tens, scores, stage utilities and full contributions. Align the utility arrays with the manifest's catalog order. Raw E is direct mean cosine. B–D are profile dot products before midrank normalization. |
| `selection.json`, `ranking.json` | Choices locked between splits, means and eligibility counts. E plus stage IDs denotes a subset. F with a colon substitutes the indicated bank method while keeping the other objectives. |
| `genre.json`, `proxies.json` | Historical label recall, other-artist retrieval, paired seed-artist bootstrap intervals and instrumental flag sensitivity. |
| `times.json`, `timing.json`, `schedule.json` | Per-file timing, compact JSON value bytes, summary statistics and hypothetical queue estimates. Stage runtimes and queue predictions are separate. |
| `paired_keys.json`, `transitions.json`, `mixing.json` | Paired estimates and wall seconds, original and masked plans, and decision counts. |
| `supplement.json` | Archived planner replays, exploratory instrument substitution, shared instrument objectives, precomputed p50/p95 milliseconds and key swap decisions. |
| `Listen.html`, `blind-key.json` | Local listening tool and organizer mapping. Preserve relative paths. Review before revealing each identity. Exported votes have a run ID and one-based trial numbers. Keep listener files separate. |

Failures stop the comparison. Use the run manifest as the completion marker. Compare deterministic values across runs excluding `elapsed_s`, `scoring_ms`, environment and relative listening paths. The full-policy parity check compares each top ten and all ten scores. The runner never imports an inference worker, dispatches jobs, opens media for analysis or writes to the source folders. Local playback begins only in the listening page. Test votes from automated QA are disposable and must never be pooled with listener responses.
