# Sprint pq1210 (#2098): where approach A's per-statement DB time goes (#2083)

These are the raw runs behind the #2083 classification. Each folder is one box run of `box-job` on approach A (site `pq1210aa`, placement `aws:us-east-1`, PlanetScale `pq1210aa` in us-east, PS-10, over Hyperdrive) with two arms: `serial` (`tests/conformance/serial-flow.py`, one request at a time) and `wp` (the 22-test wp suite). The store was reloaded before every run (52 tables, 2,609 products, 900 orders, 1 user).

Per folder: the box files (`job.log`, `conditions.txt`, `resources.txt`, the site add and remove logs, the prepare, seed, run and summarize logs of the wp arm, `results-wp.json`, `report-wp.json`, `serial-run.log`, `serial.csv.txt`), redacted by `tests/conformance/redact.py` on the box and by a second laptop pass, and `perf-serial.txt.gz` and `perf-wp.txt.gz`: the `m=perf` lines of the site Worker for each arm window, read from Workers Logs BEFORE the observability token was deleted and projected by `project.py` (this folder). Everything is gzip, so the dash gate skips upstream test names. The `.txt` suffix on the perf files is there because the scan allowlists `.log`, `.json` and `.txt`.

**Projection (`project.py`).** An allowlist: only `m=perf` lines of tier `a`, only number fields, the 6-int histograms, `method`, `path` only when it is a plain path (no `?`, so no query string), `iso`, `m`, `tier`, the numbers inside `bootPh`, and the event timestamp. No header, cookie, nonce, token, query string or `$workers` metadata field passes.

**Scan.** Before the commit, the laptop ran `tests/conformance/scan.py gather` over every pq1210 credentials file and token file (17 values), then `scan.py check` on an unzipped copy of every folder: the control passed, 80 files were scanned, and 0 had a finding. One gathered value planted in a copy of a `job.log` was found (exit 1). The projected perf files were also grepped for `_wpnonce`, `cookie`, `x-spike-token`, `$workers` and `?`: 0 files; one planted `_wpnonce` line was found. `README.md` and `project.py` are hand-written (the scan allowlist does not take `.md` or `.py`), so they were grepped for every gathered value: 0 hits, and one planted value was found. Every credential of the sprint is deleted and read back 404.

**t1 and t2 nonces.** The box redactor at 8e87cfa4 did not yet redact `_wpnonce` values (added in #2116). The t1 and t2 box files carried 4 nonces of the destroyed site `pq1210aa`. The laptop pass redacted them before staging; the site and its database are deleted.

**Folders.**

| Folder | Code | DB clock | wp suite | serial requests / boots | wp requests / boots |
| --- | --- | --- | --- | --- | --- |
| `t1` | 8e87cfa4 (#2104) | tick on (naive `dbMs`) | 21 of 22 | 70 / 32 | 364 / 106 |
| `t2` | 8e87cfa4 (#2104) | tick on (naive `dbMs`) | 21 of 22 | 71 / 22 | 363 / 83 |
| `p4` | e5967974 (#2114) | tick on (`dbWait*`) | 20 of 22 | 70 / 36 | 363 / 126 |
| `p7` | e5967974 (#2114) | tick on (`dbWait*`) | 15 of 22 | 71 / 38 | 350 / 112 |
| `p8` | e5967974 (#2114) | tick off (no `dbWait*`) | 18 of 22 | 72 / 35 | 357 / 135 |

Every wp failure is a UI locator, visibility or 10 s timeout in a different test each run (the flake class cf1209 saw); p7 had the most. Runs `p1` to `p3` were refused at start (run token shorter than the job budget, nothing ran); `p5` is not here: a second store reload ran during its setup, so its wp arm saw 0 products and stopped (no data); `p6` never ran. `p7` and `p8` replace them. Requests counted are perf lines with at least one statement.

## Method

Per arm window, from the projected perf lines (`bootsplit.py` and `connx.py` in the sprint scratch, not committed; both are a few lines over these files). A request is a boot request when its `boot` field is true (it booted a fresh isolate). ms per statement is sum `dbMs` / sum `dbN` over the class; "excl. connect" subtracts `dbConnMs`. t1 and t2 ran the pre-fix runtime (8e87cfa4, #2104), whose `dbMs` is the naive clock; p4, p7 and p8 ran e5967974 (#2114), whose `dbWait*` fields are the real wait clock (absent when the tick is off).

ms per statement, all requests / warm / boot, excl. connect in brackets:

| Run | Arm | boots / requests | all | warm | boot | boot / warm |
| --- | --- | --- | --- | --- | --- | --- |
| t1 | serial | 32/70 | 17.4 | 12.3 (12.2) | 23.9 (23.8) | 1.9x |
| t1 | wp | 106/364 | 15.7 | 11.7 (11.6) | 25.8 (25.5) | 2.2x |
| t2 | serial | 22/71 | 15.2 | 11.1 (11.0) | 24.7 (24.4) | 2.2x |
| t2 | wp | 83/363 | 14.3 | 11.4 (11.3) | 24.0 (23.7) | 2.1x |
| p4 | serial | 36/70 | 18.0 | 11.5 (11.4) | 23.9 (23.7) | 2.1x |
| p4 | wp | 126/363 | 16.0 | 11.6 (11.4) | 24.6 (24.3) | 2.1x |
| p7 | serial | 38/71 | 20.9 | 13.1 (13.0) | 27.4 (27.3) | 2.1x |
| p7 | wp | 112/350 | 17.9 | 14.4 (14.3) | 25.5 (25.2) | 1.8x |
| p8 | serial | 35/72 | 16.4 | 10.3 (10.2) | 22.8 (22.6) | 2.2x |
| p8 | wp | 135/357 | 16.4 | 12.1 (12.0) | 22.9 (22.6) | 1.9x |

Warm statements sit at 10 to 14 ms, near the lean-client floor for the same statement shapes over the same Hyperdrive path (7 to 13 ms median). Boot requests wait about 2x per statement, with connect time excluded. The all-request mean moves with the boot share. Tick off (`p8`) gives the same shape as tick on.

The classification and the findings F1 to F5 are on #2083 and #2098.
