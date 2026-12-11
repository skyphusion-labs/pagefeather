# Sprint bq1211 (#2203) item 4: the boot statement probe (#2202)

The raw run behind the item 4 verdict. The question (#2083): on a boot request a statement waits 27.3 to 33.5 ms against 10.8 to 13.0 ms warm (2.4 to 2.9x, connect excluded, sum of wait over sum of statements). Which of three candidates explains it? (1) a new isolate or connection is slow on its first statements; (2) a big first result (autoload, 294 rows, 46 KiB) is slow on a new isolate; (3) CPU on the same isolate stretches the await.

**The run.** Probe `research/bq1211-boot-stmt-probe/` at 9c540a44 (#2258), run 3 by the lead on paid test account 32ce15b8, 2026-12-11 17:38:30Z to 17:46:04Z. Placement read back `aws:us-east-1` (targeted). PlanetScale PS-10 `bq1211p` in us-east (skyphusion-testing), made for the run and deleted after it, over Hyperdrive with caching off. 120 deploys, 299 requests with rows, 1,196 statement rows. Exit 0; every read-back 404; the account baseline after equals the one before (#2202 comment 7629381160).

**Files.**

| File | What it is |
| --- | --- |
| `bq1211.csv.txt.gz` | One row per statement: `ts, cell, mode, burn, temp, sample, nonce, iso, seq, connect_ms, pos, label, wait_ms, rows, bytes`. No SQL, no row data, no host or token (the probe sends none, R5). |
| `probe-run3.log.gz` | The runner output: stranger checks, read-backs, the runner table. The local CSV path is replaced by `<scratch>` and the deleted Hyperdrive config id by `<deleted-id>` (it trips the credential-shape scan). |
| `table.py` | The per-candidate table below: `python3 -I table.py bq1211.csv.txt.gz`. |

## Per candidate (ms, the dbWait clock, connect excluded; p50 and p90 by nearest rank)

| Candidate | Cell | n | p50 | p90 |
| --- | --- | --- | --- | --- |
| floor | new isolate, statements after the first, burn none and pre | 597 | 14 | 26 |
| 1 | new isolate, new connection, first small statement | 48 | 16 | 31 |
| 1 | same requests, later small statements | 144 | 12 | 26 |
| 1 | warm isolate, first small statement | 2 | 12 | 51 |
| 1 | warm isolate, later small statements | 6 | 15 | 44 |
| 2 | new isolate, first statement big (46 KiB) | 52 | 21 | 41 |
| 2 | new isolate, big statement later in the request | 52 | 17 | 26 |
| 3 | burn before the first send, first small | 53 | 21 | 43 |
| 3 | burn before the first send, later small | 159 | 12 | 25 |
| 3 | burn before the first send, first big | 46 | 25 | 53 |
| 3 | burn while the first statement is in flight, first | 45 | 0 | 0 |
| 3 | same requests, later | 135 | 15 | 30 |

Connect on a new isolate: n 289, p50 3 ms, p90 5 ms. Mean wait per statement, new isolate, burn none (the #2083 method, sum over count): 18.8 ms, n 400.

## Verdict

**None of the three candidates explains the 2.5x.**

- 289 of 299 requests ran on an isolate that never ran before (289 distinct isolates). On those new isolates, every statement after the first waits p50 14 ms (n 597): the warm floor of #2083 (10.8 to 13.0 ms) and the lean-client floor of pq1210. A new isolate does not make its statements slow.
- Candidate 1: the first statement on a new connection waits about 4 ms more at p50 (16 against 12). One statement per connection.
- Candidate 2: a 46 KiB first result adds about 5 ms more (21 against 16). The same result later in the request costs 17.
- Candidate 3: a CPU burn before the first send adds about 5 ms to that statement (21 against 16) and nothing to the later ones (12). A burn while a statement is in flight reads 0 ms: Date.now() does not move during a spin (#2112), so this clock cannot show that case.
- Stacked, these add about 14 ms to one statement. Spread over about 63 boot statements that is under 0.3 ms per statement, not 15 to 20 ms.

**What the probe does not have.** On a product boot request, connect costs 16 to 24 ms against 5 to 11 ms warm (#2083, the pq1210 runs). On the probe's new isolates connect costs 3 ms (n 289). So the product's boot isolate is slow on all of its I/O, connect included, and the probe's light isolate is not. The difference between them is the weight of the isolate: the product boot isolate loads and runs PHP (a large WebAssembly module, pack inflation, compile) while it waits on the database; the probe's spin (candidate 3) is a short JS loop on a small script. The remaining hypothesis is that a heavy booting isolate delays the handling of its I/O. The probe cannot test it as built.

**Second run: not needed.** Warm n is small (10 requests: the platform routed almost every request to a new isolate, #2152), but the verdict rests on the new-isolate cells (n 45 to 597), and the warm floor is already measured in #2083 and pq1210. A second run would add warm samples to a comparison that does not change the verdict.

**Next.** Item 5 re-measures the boot per-statement cost with #2201 (boot statements sent from JS while PHP starts) in place. If a boot statement still waits 2x or more, the test of the remaining hypothesis is a heavy-isolate arm (load the PHP module in the probe isolate). That is outside the bq1211 budget. The probe's non-gating hardening is #2259.

## Limits

- One placement (`aws:us-east-1`), one run, one database size (PS-10).
- A new isolate here is a new deploy version, not a cold account: Hyperdrive's pool and the PlanetScale side stay warm in both classes.
- The probe opens a fresh connection on every request, warm included, so candidate 1 measures a new connection, not a reused one.
- `burn=during` is not measurable on this clock (#2112).

## Scan

Before the commit the lead ran `tests/conformance/scan.py gather` over the two credential files the run used, then `scan.py check` on an unzipped copy of both data files: the control passed (every planted canary class found, the clean file not flagged), 0 gathered values found, 2 files scanned. The one finding is `credential-shape` in `probe-run3.log`, from 4 lines where a key NAME ends in `token` (`no token: 404`, `a wrong token: 404`, `secret PROBE_TOKEN: /workers/scripts/.../secrets/PROBE_TOKEN: 200` and its `404` read-back). None carries a value: the probe token never leaves the runner, and these lines are the R4 and R7 evidence, so they are kept as written. The deleted Hyperdrive config id was replaced first. `README.md` and `table.py` are hand-written and hold no host, token or password.
