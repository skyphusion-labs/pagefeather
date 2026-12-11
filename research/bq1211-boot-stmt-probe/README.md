# bq1211-boot-stmt-probe

Research probe for sprint bq1211 (epic #2203, issue #2202, question from #2083). Not the product. CI does not deploy it; CI runs its offline tests only.

**The question.** On a boot request a statement costs 27 to 34 ms against 11 to 13 ms warm (2.4 to 2.9x, connect excluded, #2083). Which of three candidates explains the gap?

1. A new isolate or a new connection is slow on its first statements.
2. A big first result (the autoload read: 294 rows, 46 KiB) is slow on a cold isolate.
3. CPU on the same isolate (PHP compile, pack inflation) stretches the await.

## What is in the folder

| File | What it is |
| --- | --- |
| `probe.mjs`, `index.mjs` | The probe Worker. `index.mjs` wires the lean client of the product (`runtime/mysql-lean.js`); `probe.mjs` is the pure handler. |
| `seed.sql`, `make-seed.mjs`, `teardown.sql` | The `bq1211_autoload` table (294 rows, 46 KiB), its generator, and its drop. |
| `run.mjs`, `runner.mjs` | The runner: deploy, close-door proof, sample, CSV and table, teardown, read-back. |
| `*.test.mjs` | Offline tests. A fake Cloudflare API and the real probe handler. |

## The probe

One door: `GET /?mode=<order|size|hello>&burn=<none|pre|during>&k=<1..6>&iters=<1..50000000>`, header `x-probe-token`. Without a valid token: a plain 404 before any counter, connect or spin. Each request opens one fresh connection and runs a fixed list of read-only statements, each timed with the product's own dbWait clock (`runtime/db-clock.mjs`, #2114): reply stamp minus the stamp before the send, connect excluded.

| Candidate | How the probe isolates it |
| --- | --- |
| 1. first vs Nth on a fresh connection | `mode=order`: k small statements in a row. Read position 0 against 1 to k-1. |
| 2. small vs autoload-sized result | `mode=size`: big, small, big, small. Read `big` at position 0 against `small` at position 0 of `order`. |
| 3. CPU contention | `burn=pre` (spin before the first send) or `burn=during` (the first statement is in flight while the isolate spins), with `order` or `size`. |

Cold against warm: a sample is **cold** when the probe says `seq` 1 and an `iso` id never seen before. Otherwise it is warm. The probe reports both, so the classification is measured, not assumed.

**Fresh isolate per sample: a new deploy version per cold sample.** An isolate runs one version of a script. The runner uploads the script again with a new `RUN_NONCE` binding, which makes a new version. The first request that answers with the new nonce is served by an isolate that never ran before. Requests that still answer with the old nonce (the new version is not everywhere yet) are not counted. The cost is one upload per cold sample (free). A forced recycle was not used: there is no API that guarantees one.

After each cold sample the runner sends `--warm-per-deploy` more requests (default 2) of the same cell to the same version: warm samples on a warm isolate, each still on a fresh connection.

## Controls (ernst TM-BQ1211, #2203 comment 7625454082)

| Row | Control | Where |
| --- | --- | --- |
| R1 | A per-run token, account only, expiry within 24 h. A lead step (below). | lead |
| R2 | The run refuses unless `CF_ACCOUNT_ID` starts with `32ce15b8`, and the API says the token reaches exactly that one account. No route, no custom domain, no zone call. | `runner.mjs` `guardAccount` |
| R3 | A read-only PlanetScale password on the per-run database `bq1211p` (step 3). A lead step. The runner reads it from a mode-600 file and only hands it to the Hyperdrive config. | lead, `parseDbFile` |
| R4 | The token header is checked before any database work; a plain 404 otherwise. The runner proves a 404 for no token, a wrong token and a wrong value in the URL (the real token never goes in a URL: Workers Logs keep URLs), then stops if any answers anything else. Before the three stranger checks the runner waits, to the 60 s bound, until the probe is live (the right token in the header answers 200 with the run's nonce): workers.dev routing lags after the enable (measured 2026-12-11: `404` with body `error code: 1042` at t+0 s, the Worker's own `Not Found` at t+3 s). Each stranger check is judged on the answer that reaches the Worker: exactly `404` with body `Not Found` passes, anything else is an R4 FAIL. A `404` with body `error code: 1042` means the platform did not reach the Worker, so the check did not run; the runner waits one step and re-sends the SAME request, to the same 60 s bound, and logs the re-send count. Still 1042 at the bound stops the run with "R4 COULD NOT RUN" and is never a pass; a 1042 is never accepted as a 404 (measured 2026-12-11: 1042 at t+0 after the enable, the Worker's own 404 from t+3 s; in the real run the ready wait passed and the first stranger still got 1042, so routing flaps). The upload sets observability off and the run reads it back; it stops unless it reads off. **Off is `observability: null`, absent, or `{enabled: false}`** (S3). The real API answers `null` for a script uploaded with `{enabled: false}` (measured 2026-12-11, account `32ce15b8`: the upload metadata said `{enabled: false}`, the settings read at 200 said `observability: null`). `{enabled: true}`, `{}` or any other value is a stop. The vantage is the host that runs the runner: public internet, no Cloudflare credentials. workers.dev is on, preview URLs are off, both read back. | `probe.mjs`, `runner.mjs` |
| R5 | No SQL in, no row out. A short enum picks the statements. The answer and log lines hold labels, times, counts and sizes. The burn has a top value (50,000,000 iterations) and the Worker has `cpu_ms = 2000`; the run reads it back and stops unless it reads 2000. | `probe.mjs`, `runner.mjs` |
| R6 | The cost is printed before the run (`--plan` prints it and calls nothing). Caching off, Smart Placement off. The runner makes no database; the lead makes one per run (step 3), a paid resource, and states its cost in the window announcement. The lead announces the window and reads the account baseline. | `run.mjs`, lead |
| R7 | The script secret, the script, and the Hyperdrive config: one read each BEFORE the delete (polled to the same bound until it answers 200) and the same read AFTER it (polled, bounded, it must answer 404). A read that cannot answer 200 first fails the run. The final list calls for the `bq1211` prefix print their totals. Any read-back that is not 404 is exit 1. The teardown runs on every path: an error, a refusal after a create, and SIGINT, SIGTERM or SIGHUP. A Hyperdrive create whose answer is lost (no id) is found by its exact name, deleted, and read back 404 by the same call; the run refuses at the start if any `bq1211` Hyperdrive config already exists. | `runner.mjs` `teardown` |
| R8 | No account id, database host or token in the committed code (a test scans for it). | `runner.test.mjs` |

## The run (the lead; paid account, nothing here runs in CI)

Every resource name starts `bq1211` (`bq1211-boot-probe`, `bq1211-boot-probe-hd`).

1. Announce the window on #1751 and read the account baseline (R6).
2. Mint the per-run Cloudflare token (R1): account `32ce15b8` only, expiry within 24 hours, permission groups:
   - Account: **Workers Scripts: Edit** (upload, delete, secrets, workers.dev subdomain, subdomain read)
   - Account: **Hyperdrive: Edit** (create, read, delete, list)
   - Account: **Account Settings: Read** (the account guard lists the accounts the token reaches)
   - No zone permission. No other account.
   - The token that mints this token (the privileged one) is never given to the runner. The runner gets only the per-run token.
3. The test org has **no standing database**. Make a per-run database `bq1211p` (PS-10, us-east, billed through Cloudflare: `createDatabaseSignature`, then `pscale database create`). Create a read-only password named `bq1211-probe` on it (R3), and apply `seed.sql` with a writer, as a plain `mysql < seed.sql` (the file has no comment-only line, so Vitess does not answer error 1065 "Query was empty"; a test pins this). Write a mode-600 file with `DB_HOST`, `DB_PORT`, `DB_NAME`, `DB_USER`, `DB_PASSWORD` (the probe password) for the runner. If the seed writer is a new password, delete it after `seed.sql` is applied and read it back gone. The database is deleted in step 5.
4. Run, from the repo root, with Node 22 or later:

   ```
   CF_API_TOKEN=<per-run token> CF_ACCOUNT_ID=<test account id> BQ1211_DB_FILE=<mode-600 file> \
     node research/bq1211-boot-stmt-probe/run.mjs --out research/bq1211-boot-stmt-probe/out/bq1211.csv
   ```

   Read the token and the file from a mode-600 source; never put a value on the command line. `--plan` first prints the cost. Exit 0 means sampled and every read-back was 404.
5. After the run (R1, R3): delete the PlanetScale password and read it back gone; delete the per-run database `bq1211p` and read it back 404 (this also removes the table; `teardown.sql` drops the table alone, for a run that keeps the database); delete the mode-600 database file; delete the per-run token and read it back not active; read the account baseline.
6. Post the table (the runner prints it; the CSV is the raw data) on #2202 with n stated.

Default size: 6 cells (`order` and `size`, each with burn `none`, `pre`, `during`), 20 cold samples each, 2 warm requests per deploy: 120 cold and 240 warm samples, 121 deploys, about 365 requests and at most 1,440 statements. Expected cost: nothing beyond the Workers paid plan the account already has. Uploads, workers.dev and Hyperdrive config creation have no per-use charge; the request count is under the plan's allowance by orders of magnitude (a retry storm is bounded to 20 polls per deploy). The per-run database is the one paid item and the lead prices it in the announcement; the read-only password costs nothing. Cap it with `--n-cold`, `--warm-per-deploy` and `--cells`.

## Reading the result

`out/*.csv` has one row per statement: `ts, cell, mode, burn, temp, sample, nonce, iso, seq, connect_ms, pos, label, wait_ms, rows, bytes`. The table gives p50, p90 and n per `(mode, burn, temp, label, first or later)`. p50 and p90 are nearest rank (the value at rank ceil(p x n)). The second table gives:

- `cold1/warm1`: the p50 of the first statement on a cold isolate over the same on a warm one. The gap in #2083 is 2.4 to 2.9.
- `first/later`: the first statement over the later ones inside one temperature (candidate 1).

Candidate 2 reads from `size` against `order` at position 0. Candidate 3 reads from `pre` and `during` against `none`.

## Limits

- **Date.now() moves only at I/O** (#2112). A CPU burn is not in the clock by itself; `during` shows whether a busy isolate delays the reply stamp, which is how candidate 3 could appear in production. `pre` shows nothing unless the burn changes what follows (the connection, the isolate's scheduling). A flat `pre` and a flat `during` is a result: candidate 3 does not explain the gap on this clock.
- A cold sample is a new version, not a cold start of the whole account: Hyperdrive's pool and PlanetScale's side stay warm. That is the point (isolate against connection), and it also means a cold-start cost inside Hyperdrive itself shows up as the same for cold and warm.
- The probe is one Worker in one placement. A different region measures a different floor.
- The Cloudflare API shapes the runner uses (the accounts list, `placement` in the upload metadata, the script settings and secrets reads, the workers.dev subdomain) are written from the docs and the repo's own provisioning code and tested against a fake. The first real run is the first test against the real API. The runner prints the placement as the API reads it; compare it to `aws:us-east-1`.
- The Hyperdrive config is made with the probe password; the runner never prints it.
- **Read lag on the real API** (measured 2026-12-11, account `32ce15b8`). After the first upload answered success, the script settings, the secret read and the script read answered 404 code 10007 ("does not exist") at t+0 and t+10 s, and 200 from t+20 s. So the runner polls every read that follows a create, to a bound of 60 s (every 2 s, 31 reads): a 404 inside the bound is lag, a 404 at the bound stops the run. This holds for the settings read after the upload (placement, `cpu_ms` and observability are read from the answer that is 200) and for the teardown read BEFORE each delete (R7), so a lagged 404 is not taken as "nothing to prove". The start guard takes a 404 as "the script is absent" only with code 10007 or 10222; a 404 with another code is a wrong path and the run refuses. After a delete the settings read went to 404 within 5 s, and the existing bounded read-back poll handles that side.
