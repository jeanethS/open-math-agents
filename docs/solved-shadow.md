# Check a solved list outside the Worker

This is a shadow comparison of the **full statistics renewal** with `LIVE_COPY=1` and `SPLIT_CLOSE=0`. It reads an operator-supplied local capture and prints one JSON record. It has no network client, publisher, Worker binding, scheduler or lease authority. A match does not establish that the ledger caught up with main or that a problem is safe to hand out.

Use Node 24, a pinned read-only checkout matching the capture's build and a separate private state directory. No npm install is needed. The parent of the state directory must exist.

```sh
node --experimental-strip-types --test tests/solved-shadow.test.mjs
node --experimental-strip-types tools/solved-shadow.mjs /path/to/capture /path/to/private/state
```

| Exit | Result | Interpretation |
| --- | --- | --- |
| 0 | match | Identical sets of problem IDs and polarities, independent of order |
| 1 | different | `missing` in the reference, `extra` in the reference, or shared IDs with changed `polarity` |
| 2 | unknown | Busy, invalid, incomplete, changed, unsupported or stale inputs, or an I/O failure |

Treat a timeout, missing output or any other exit as unknown. Compare the logged capture time, live counted time, ages in ms, main commit, digest of the database snapshot ID, code and input digests, reference digest and totals. No rows, handles or proof text are logged. At 300 seconds either age makes the result unknown, even when the displayed counts agree. A live copy produced by the site's [fallback](../lib/db.ts) can differ from a fresh full renewal. Investigate timestamps and source versions before attributing drift.

## Minimum future read access

The command needs **only local files**. A future trusted exporter would need the following limited reads. Keep all service credentials outside this process. No grant, export job or live run is part of this change.

| Local file | Source and format |
| --- | --- |
| `bmeta`, `meta`, `bN`, `sN` | Read the two [ledger](../lib/ledger.ts) manifests and their shards in DESK_KV under `ledger:v1:`. Verify the key inventory under that prefix. Use the existing JSON shapes and canonical ISO merge times. |
| `catalog.json` | Effective [build catalogue](../lib/catalog.ts) after overrides and corrections. Array of objects with `id`, `kind` and numeric `difficulty`. Use the same build's twins and rule files. |
| `solved_compact.db`, `steps_compact.db`, `stats.db` | Complete read-only results for [compact solutions](../lib/solvedrows.ts), [compact steps](../lib/steps.ts) and raw `stats` from the same DB snapshot. Only `stats.solved` is needed from the counters. Preserve solution PR keys, step data and timestamps. |
| `live.json` | Independently observed `json1:ledger-merged-stats` from DESK_KV. Preserve `at`, `value.countedAt` and `value.solved`. Each solved row has `problem_id` and `polarity` of `proof` or `disproof`. |

Use explicit time zones for ledger manifest and database timestamps. Database rows can use PostgreSQL offsets and up to six fractional digits. Even one microsecond past the cutoff invalidates the capture. A compact step's optional overrides may supply finite points, including zero, and must preserve its identity and reduction.

Use a dedicated directory of regular JSON files. Stage one immutable generation, then expose it atomically. Its `manifest.json` contains the following fields.

| Field | Contract |
| --- | --- |
| `v`, `splitClose` | Number `1` and string `"0"`. A change in the mixed-closure policy requires a new comparison. |
| `at`, `main`, `db` | UTC cutoff in Unix milliseconds, full lowercase 40-hex source commit and a nonsecret opaque snapshot ID (letters, digits, dot, underscore or hyphen, up to 100 characters). |
| `files` | Filename to lowercase SHA-256 of exact file bytes for every input except the manifest. No extra files. |
| `complete` | Boolean true only after verifying the build, snapshot, both ledger inventories and ingestion through the declared cutoff. Omit or set false if uncertain. |

The exporter needs read-only access to the matching repository revision and ingestion and queue watermarks. Reconcile additions, replacements, deletions and withdrawals against the source interval, including unlisted shards and pending ingestion. Reconcile any unlisted shards into the capture manifests or mark the capture incomplete. Recheck source watermarks before committing the manifest. Never advance the cutoff on an old export. Checksums detect damaged bytes. They cannot establish completeness or authenticate an exporter. Historical shard dates may predate the capture.

The command [combines both ledgers](../lib/ledgercore.ts) by PR, reconstructs nested closures and applies the same first-solve, twin and disproof rules. A compact DB solution can suppress the corresponding ledger entry even when raw statistics omit it. In that case the replay and the live copy can agree while both miss a disproof. Reconcile such differences before declaring a capture complete. Each replay starts from current inputs so removed evidence can disappear. Desk-only withdrawal and review vetoes still belong to the desk. The comparison covers neither those decisions nor points, profiles or other statistics.

## Operating envelope

After separate operational approval, an operator can invoke one low-priority process every five minutes with a two-minute timeout. Use a host with verified spare capacity and a 2 GiB trial memory allowance. Do not contend with the checker or publisher. Allow 256 MiB for one capture, at most 32 MiB per file, plus a 1 MiB manifest and 64 MiB for the cache and its temporary replacement. Reserve separately for staging the next capture.

Use one private local state directory per comparison. Atomic lock creation excludes overlapping runs. After a hard stop, verify the process is gone before removing a leftover lock directory. Every invocation verifies local file digests and compares the reference. Only a change to the replay inputs, rules or runtime, an earlier cutoff or a bad cache requires another full replay. The cache holds one generation of IDs and polarities. It cannot be used to serve requests.

To stop, omit the next invocation and discard the private state after the process exits. No shared state needs restoring. Any future publishing design requires multiple verified real renewals and separate review. First check whether an existing strongly consistent pointer can be reused. No database or storage changes are proposed here.
