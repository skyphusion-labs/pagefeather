# Sprint ab1210 (#2155): approach A boot cost, cache check, re-measure

These are the projected runs behind the ab1210 results on #2153, #2154 (#2083) and #2152 (#1169). Each folder is one box run of `tests/conformance/box-job.sh` on approach A at main `85a32bc9` (except `m2`): site `ab1210aa`, PlanetScale `ab1210aa` in us-east, PS-10, over Hyperdrive, `OBJECT_CACHE_SEQLOCK=1` (throwaway only). The store was reloaded and read back before every run (52 tables, 2,609 products, 900 orders, 1 user).

| Folder | Sha | Arms | Placement | Settings | Outcome |
| --- | --- | --- | --- | --- | --- |
| `m2` | `e6037f94` (throwaway mutant: `runtime/seqlock.mjs` `bump()` returns before its SQL; branch deleted at close) | cache | aws:us-east-1 | L2 on | A3, A4 FAIL (A11 red, as required); A1, A6 FAIL |
| `c1` | `85a32bc9` | cache | aws:us-east-1 | L2 on | A3, A4 PASS; A1, A6 FAIL (#2190) |
| `w1` `w2` `w3` | `85a32bc9` | serial, wp | aws:us-east-1 | L2 off | wp 21, 19, 21 of 22 |
| `s1` | `85a32bc9` | serial, wp | smart | L2 off | site add stopped at the versions table install (#734); no arm ran |
| `s2` | `85a32bc9` | serial, wp | smart | L2 off | site add passed; serial 10 rounds; wp global setup timed out (30 s) before any test, not measured |

Per folder:

- `perf-*.txt`: the `m=perf` lines of the site Worker in each arm window (`perf-cache` = the whole cache-arm window, `perf-add` = the site add), read from Workers Logs BEFORE the observability token was deleted and projected by `project.py` (this folder, the same file as `docs/results-raw/pq1210/project.py`). `tab.py` (per statement, boot share, isolates) and `p95.py` (draft save) are the counting scripts behind the comments.
- `cache-check.log.txt`, `oc-evidence.json` (m2, c1): the cache arm's verdict lines and the draft save `x-oc-stats` read, as the box wrote them.
- `results-wp.json` (w runs): the 22 wp test titles and their status.

Everything is gzip, so the dash gate skips upstream test names. The `.txt` suffix on the perf files is there because the scan allowlists `.log`, `.json` and `.txt`.

**Projection (`project.py`).** An allowlist: only `m=perf` lines of tier `a`, only number fields, the 6-int histograms, `method`, `path` only when it is a plain path (no `?`, so no query string), `iso`, `m`, `tier`, the numbers inside `bootPh`, and the event timestamp. No header, cookie, nonce, token, query string or `$workers` metadata field passes.

**Method.** A request is a boot request when its `boot` field is 1. ms per statement = sum `dbMs` / sum `dbN` over requests with `dbN` of 1 or more; "excl. connect" subtracts `dbConnMs`. Draft save = `POST /wp-admin/post.php` (Quick Draft, serial-flow.py) and `POST /wp-json/wp/v2/posts/<id>` (REST), `wallMs`, nearest-rank p95. Isolates = distinct `iso` values (R22: from the perf line, never a response header).

**Scan (R23).** Before the commit, the laptop ran `tests/conformance/scan.py gather` over every ab1210 credentials file, token file and database password line of the kit (13 values), then `scan.py check` on an unzipped copy of every folder: the control passed, 19 files were scanned, and 0 had a finding. One gathered value planted in a copy of a `cache-check.log.txt` was found (exit 1). Every data file was then grepped with counts for `_wpnonce`, `nonce=`, `x-spike-token`, `$workers`, `key=` and `?`: 0 files each; one planted `_wpnonce` line was found. `cookie` matches 2 files: line 10 of both `cache-check.log.txt` files is the A5 verdict text ("after a password change the old cookie is refused on every read"), which holds no cookie value. `README.md` and the three `.py` files are hand-written (the scan allowlist does not take `.md` or `.py`), so they were grepped for every gathered value: 0 hits, and one planted value was found.

**Limits.** Three runs per arm is a small sample; w2 ran slower than w1 and w3 in both arms. The wp arm's request mix differs from run to run (failed tests stop early). Workers Logs sampling was not measured; counts are the events the query returned.
