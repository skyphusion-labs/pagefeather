# Runbook: the conformance run on every tier

This runbook tells you how to run the official WordPress and WooCommerce test suites against every tier in the README conformance table, and how to publish the result. Follow it step by step. Do not rediscover a step: if a step is wrong, fix this file in the same PR as the run.

First written for sprint cf1209 (epic #2068, 2026-12-09). The v0.3.0 baseline it replaces is #1558 (stock) and #1682 (Pagefeather).

Status: complete for sprint cf1209. Its results are the `#2068` rows in `docs/results.md`.

## 1. The tiers and the arms

A **tier** is one way to run a site. An **arm** is one test suite on one tier.

| Tier | What it is | Job | `SITE_KIND` | `PF_TIER` |
| --- | --- | --- | --- | --- |
| stock | Stock wp-env in Docker at the same pins. No Pagefeather. The reference. | `tools/box/jobs/cf1209-stock/job.sh` | n/a | see section 6 |
| WfP b-dosql | `deploy/wfp/site add`, the built-in database | `tests/conformance/box-job.sh` | `b-dosql` | `WfP` |
| WfP kind a | `deploy/wfp/site add --kind a`, MySQL through Hyperdrive | `tests/conformance/box-job.sh` | `a` | `Hyperdrive` |
| approach A | `deploy/deploy.sh VARIANT=a MYSQL=external`, a standalone Worker | `tests/conformance/box-job.sh` | `approach-a` | `Hyperdrive` |

The arms are `wp` (wordpress-develop e2e), `wc` (WooCommerce e2e) and `wc-api` (WooCommerce API tests). The pins are in `tests/conformance/pins.env`. The exclude lists are in `tests/conformance/exclude/`. Expected test totals: `wp` 22, `wc` 229, `wc-api` 214 on stock and the Hyperdrive tiers and 244 on b-dosql (BL1681-ANSWER).

## 2. Accounts: where each tier may run

- Test sites run ONLY on the paid test account `32ce15b8` (WfP and Hyperdrive) or the free test account `b7fc7545` (R2 for results).
- NEVER the production account `fabcb25d`. NEVER the production site map `wp-wfp-sites` (KV `6b50a17e`, it serves ggc.sh). #2067 records a test site that landed there.
- The box job refuses any account that is not on its test list, and the production site map, before any API call (#2069, #2072).
- Do not use the Pro test zone `pftest-75dlo.site` while #2048 holds it.

Before the first write, read the account back with a short read token (section 4) and record the result in the ledger: namespaces, scripts, KV, Hyperdrive, R2, D1, tokens.

## 3. The ledger and the names

- Keep a ledger file for the sprint. Declare every name BEFORE you create it. Teardown deletes only declared names, each by exact name, each with a read-back.
- Use the sprint tag in every name (`cf1209da`, `cf1209-wfp`, ...).
- The WfP stack on a shared test account needs its own names. Set `NAMESPACE`, `WFP_OUTBOUND`, `WFP_SITEMAP_TITLE` and `WFP_STATE_BUCKET` (#2072). Never use `wp-wfp`, `wp-wfp-sites`, `wp-dispatch` or `wp-wfp-outbound`: another sprint's teardown deletes those by exact name on the same account.
- A sprint that shares the account (for example the npx exit proof) may refuse to start while any WfP namespace exists. Agree a window with it, and create your stack outside its window.

## 4. Tokens (mint, use, delete, read back)

- Mint each token for one job, with the least groups and a short expiry. Record the id, name, groups and expiry in the ledger. Never print the value.
- Account tokens on `32ce15b8`: mint with the account mint token (`POST /accounts/<id>/tokens`).
- User tokens for `b7fc7545` (R2 results bucket and its S3 key): mint with the user mint token (`POST /user/tokens`, resource `com.cloudflare.api.account.<id>`). The S3 key id is the token id; the secret is the SHA-256 of the value.
- Delete: `DELETE .../tokens/<id>` must answer 200, then `GET .../tokens/<id>` must answer 404. Record both codes. Remove the local file.

## 5. The box

- `tools/box/box.py create <run> <job>`, `status`, `fetch <run> <dir>`, `destroy <run>` (`tools/box/README.md`). A run name is never reused.
- Set `BOX_OUTPUTS` in the SAME shell for `fetch` as for `create` (`out.tgz STOP.txt?`). Without it, `fetch` gets only `box.log`.
- A status watcher must match whole lines: `done True` or `FAILED True`. The status output always holds the words `done` and `FAILED`, so a substring match fires at once.
- Bound every wait. A watcher exits on its own and notifies the lead.
- `destroy` must read back `instance_left False` and `firewall_left False`.

## 6. The stock tier

- No credentials. The box only PUTs results to presigned URLs.
- Run the suites as the non-root user `pf`, never as root. As root, WP-CLI refuses to run ("YIKES! ... running this as root") and wp-env cannot write the checkout (run 1, below).
- Give the user's uid to wordpress-develop's containers as `PHP_FPM_UID` and `PHP_FPM_GID`. If you do not, the containers cannot write `wp-config.php` in the checkout (run 2, below).
- Run wc-api with `PF_TIER=Hyperdrive`, as #1558's `runner.py --tier Hyperdrive` did, so the `[Hyperdrive]` exclude row applies. If you do not, wc-api runs 244 tests, not 214 (run 2).
- Use Node 24 for every arm, as `box-job.sh` does. Under Node 20 (the `.nvmrc`), the wp arm's Playwright config fails with an ESM import error (run 3).
- On a wp-arm failure, the job saves the container logs in its outputs.
- A valid stock result for one arm can come from a different run than another arm. cf1209 took wc and wc-api from run 3 and wp from run 4.

## 7. The Pagefeather tiers

1. **Stack.** Run `deploy/wfp/up.sh` with `SITES=none` and the sprint's own names (`NAMESPACE`, `WFP_OUTBOUND`, `WFP_SITEMAP_TITLE`, `WFP_PROBE=wp-wfp-probe-<stack>`, `WFP_STATE_BUCKET`, `WFP_STATE=r2`, every `WFP_SAAS_*` unset). Start it only when the 1-minute load is below 8: the local file-trace probe fails on a loaded laptop. `up.sh` also deploys account-wide names that have no override: `pf-purge-budget`, `wp-cacheprobe` and `wp-cacheprobe-direct`. Declare them in the ledger, and agree them with any sprint that shares the account.
2. **Databases.** Make one PlanetScale database per MySQL site (`us-east`, PS-10, billed through Cloudflare) with a service token that can only create databases. That token gets a full grant on each database it makes. Put the Worker in the same region (`PLACEMENT=aws:us-east-1`).
   **Azure (az1212, pagefeather#2309).** To run the MySQL tiers on the shared Azure MySQL server, set `MYSQL_PROVIDER=azure` at the top of the job script text (it is not a secret; the default is `planetscale`). Any other value is refused in the preflight. Then:
   - `MYSQL_HOST` is `<server>.mysql.database.azure.com`. The preflight refuses any other host.
   - Make one database per arm, named `<SITE_TAG><x>`, and one least-privilege MySQL user per database. Each user has grants on its own database only, and the grants include `TRIGGER` (the versions cache needs triggers). The user name is 1 to 32 characters of `A-Za-z0-9_`. It must not be the database name. `pfadmin`, `azure_superuser` and `root` are refused: the admin login never goes to a box.
   - TLS is required. The `mysql` client checks the server certificate (`VERIFY_IDENTITY`).
   - For `WP_STORE=preloaded`, load the store from the laptop (see [sample-store-into-throwaway-mysql.md](../engineering/sample-store-into-throwaway-mysql.md)) before the box.
   - The job sets `HYPERDRIVE_PROVIDER=azure`. Azure has triggers, so `OBJECT_CACHE_VERSIONS` stays on. The preflight output and `conditions.txt` name the provider and say the versions cache is expected on. On PlanetScale it is off.
   - The lead drops the databases and users after the run, as with PlanetScale. The job never makes or drops them.
3. **The wp arm's store.** On kind a and approach A, preload the sample store into the wp database with the `mysql` client BEFORE the box, then run the box with `WP_STORE=preloaded`. Prepare the store with the site's own origin. On kind a that origin is `https://wp-<site>.<subdomain>.workers.dev`; on approach A it is `https://<site>.<subdomain>.workers.dev`. Read back 52 tables and 2,609 products. The job's own loader on kind a races the site's cron (#1829).
4. **The run token.** Mint it with an expiry more than `BUDGET` seconds ahead (the job refuses with exit 18 when it expires within 115,200 s). Release the credentials to the box (`box.py release`) and check `head_after 404`.
5. **Public identifiers.** `box.py create` refuses a job whose text holds a credentials-file value (`SecretInUserData`). The database names equal the site names, so pass `BOX_PUBLIC_KEYS="CLOUDFLARE_ACCOUNT_ID PLACEMENT MYSQL_DATABASE_WP MYSQL_DATABASE_WC MYSQL_DATABASE_WCAPI"`. Users and passwords stay checked.
6. **Runs.** One box per tier, all arms on one box. Watch it with a bounded watcher, then `fetch` and `destroy` in the same script. Write `destroy` into that script and read back `instance_left False`; cf1209 found two boxes still running hours after their fetch.
7. **Repeats.** A run that did not reach its suite is no result. Repeat it on a new box with a new run name. Record each attempt.
8. **The serial arm and the DB wait mode (approach A only, pq1210 #2100, #2112).** `ARMS` may name `serial` (it needs `WP_STORE=preloaded`; the preflight refuses it elsewhere). It runs on the wp site after the preloaded store is ready and BEFORE the wp arm: `tests/conformance/serial-flow.py` logs in as the site admin, then `SERIAL_ROUNDS` rounds (default 10, 1 to 50) of the wp arm's slow flows (dashboard, Quick Draft, post list, trash, post-new, REST draft save and delete), one request at a time, 300 ms of sleep before each, no asset fetch, no redirect followed. It ships `serial.csv.txt` (`round,step,method,path,status,wall_ms`; no query, no nonce, cookie, body or password; `.txt` because the output allowlist takes `.log`, `.json` and `.txt` only). A step with an unexpected status fails the job (exit 22) and names the step in `conditions.txt`. `DB_CLOCK_TICK` (the var name is kept; it turns on the DB wait mode: each statement's wait, a histogram and in-flight counts on the perf line, no timer and no CPU or round-trip split; unset, `on` or `off`; anything else, or any other tier, is refused before any API call) is exported to `deploy/deploy.sh` for every site the job adds, and recorded in `conditions.txt`; the deploy-side gate that reads it is #2099. The job log and `conditions.txt` give the UTC window of the serial arm and of the wp arm: join Workers Logs by those windows. The serial arm leaves its quick drafts in the trash of the throwaway site.

## 8. Merge-queue watcher

- Read queue state with GraphQL: `repository(owner:"skyphusion-labs",name:"pagefeather"){pullRequest(number:N){state isInMergeQueue mergeQueueEntry{state position}}}`.
- Read why a PR left the queue from `timelineItems(itemTypes:[REMOVED_FROM_MERGE_QUEUE_EVENT]){nodes{... on RemovedFromMergeQueueEvent{reason}}}`.
- `gh pr view --json isInMergeQueue` does not exist and errors. Never mask a poll's exit code.

## 9. Teardown

Do it in this order. Read back each step.
1. Boxes: `box.py destroy <run>` for every run in the ledger. Then list the Vultr instances and firewall groups, and check that no `pfbox-<sprint>` label is left.
2. Stack: `deploy/wfp/down.sh` with the same environment as `up.sh`. Each name must answer API 404. `down.sh` also removes the account-wide probe Workers and `pf-purge-budget`.
3. R2 buckets on the test account (the state bucket, `wp-test-fixtures`): empty each one, then `DELETE` it, then `GET` must answer 404.
4. Tokens on the test account: `DELETE`, then `GET` must answer 404. A deleted run token must get 401.
5. Tell any sprint that shares the account that your window has ended, and list what you deleted.
6. PlanetScale: `pscale database delete` with the create token. The token then loses its read, so read back with an org-level token (`database list` empty, or the names absent). Delete the service token through the API (`DELETE /v1/organizations/<org>/service-tokens/<id>`, 204, then `GET` 404); the CLI refuses this when it is logged in with a service token.
7. Free account: empty and delete the results bucket with its own R2 token, then delete that token with the user mint token.
8. Instrument branches and worktrees.
9. The final read-back: the account must equal the baseline of section 2.

## 10. From results to the docs

1. Raw data: for each run, gzip `results-<arm>.json`, `report-<arm>.json` and the run, seed and prepare logs, plus `job.log` and `conditions.txt`. Put them in `docs/results-raw/<sprint>/<tier>-<run>/`. Before copying, run `tests/conformance/scan.py gather` over every credentials file and token file of the sprint, then `scan.py check` on an unzipped copy. Plant one gathered value in a copy of one file and check that the scan goes red.
2. Classify each failing test against the earlier run (same pins): pass-to-fail, fail-to-pass, fail in both. Read the slowest request and the write-loss, memory-reset and php-fatal events in the test's window from Workers Logs. Do this BEFORE you delete the observability token.
3. Rows: one `docs/results.md` row per tier and arm, with the Id `#<epic> <tier> <arm>`. An arm with several runs uses `**median M of T over K runs (A to B)**`. A run that did not reach its suite uses `**NOT RUN, ...**`. A row that tests a cause gets an Id that does not start with the run tag, so the README does not read it.
4. README: set `run=` on the `conformance:begin` marker, then run `python3 -I tests/ci/readme_conformance.py README.md docs/results.md`. Never edit the block by hand: CI runs `--check`.
5. Update `docs/guide/limits.md` and the plain words under the README table.

## Known failures and their causes

| Run | Date | What failed | Cause | Fix |
| --- | --- | --- | --- | --- |
| cf1209-stock-run1 | 2026-12-09 | All three stock arms: no report (exit 22 in 12 min) | The job ran the suites as root. WP-CLI refuses root (wc, wc-api). In wp, MySQL was healthy (compose said so); WP-CLI in the cli container could not write `wp-config.php` in the root-owned checkout, and install.js then printed its "database did not accept connections within 120 seconds" retry message. That line is not a MySQL timing. | Run as `pf` (#2073 round 2) |
| cf1209-stock-run2 | 2026-12-09 | wp: `Could not create new 'wp-config.php' file` again, as `pf`. wc-api: 244 tests, not 214. wc ran: 224 of 229, the same as #1558. | wp: the containers ran PHP as uid 1000 and `pf` is uid 1001, so PHP could not write the checkout. Run 3 passed the install with `PHP_FPM_UID` set to 1001 (confirmed). wc-api: `PF_TIER` was cleared, so the `[Hyperdrive]` exclude row did not apply. | #2073 round 3 |
| cf1209-stock-run3 | 2026-12-09 | wp: Playwright config SyntaxError (ESM import). wc 224 of 229 and wc-api 211 of 214 ran and are valid. | Node 20 from `.nvmrc` | Node 24 for every arm (#2073 round 4); run 4 wp 22 of 22 |
| cf1209-d1, -k1, -a1 | 2026-12-09 | refused with exit 18 before any site | The run token expired within the job's 115,200 s budget | Mint it with a longer expiry, or widen it with `PUT` (value unchanged) |
| cf1209-k1, -a1 (create) | 2026-12-09 | `box.py create` refused: `SecretInUserData` | The database names (equal to the site names) and `PLACEMENT` are in the credentials file and in the job text | `BOX_PUBLIC_KEYS` (section 7) |
| cf1209-a2, -a2-r2, -k1-r3 | 2026-12-09 | site add exit 1: the observability settings `PATCH` answered 10002, so logs went OFF and the job removed the site | A Cloudflare Workers API degradation on the account (about 20:58Z to 21:19Z; script GET 500 on 10 of 15) | #2078 (no retry). Gate new launches on an API health check: 3 rounds of 10 reads, all ok |
| cf1209-k1-r2, -d1-r2 | 2026-12-09 | site add exit 1: a dispatcher read-back answered 500 | The same API degradation | #2078 |
| cf1209-k1-r4 | 2026-12-10 | `site remove cf1209kb` exit 1 | `terraform init` could not reach registry.terraform.io; no retry, no plugin cache | #2085. Remove the site from the laptop with the same stack env |
| cf1209-k1-r4 (wp) | 2026-12-09 | wp: SAMPLE STORE NOT LOADED, STOP | The loader's row check races the site's cron (#1829) | Preload the store and use `WP_STORE=preloaded` (section 7) |
| cf1209-k2, -az2r, -dbh1 | 2026-12-10 | site add exit 1: settings or exports could not be read back after the upload, so logs went OFF | The first settings read and the exports read-back have no retry and log no status | #2088 |
| cf1209-az2 | 2026-12-10 | wp seed: permalinks stayed plain, so the WooCommerce pages answered 404 | The seed found no nonce on options-permalink.php (GET 200, no POST followed); seen once | Repeat. File an issue if it happens again |
| cf1209-d1-r3, -dbn1, -dbc1 | 2026-12-09 | b-dosql seeds and setup answered 500 | The lazy engine's hot-profile default (#1564) | #2089 |
| cf1209-a1-r3 | 2026-12-09 | approach A wc: the global setup login timed out (10 s) | Cold isolate boots on PlanetScale (#2083) | Open |
| v0.3.0 baseline (#1682) | 2026-12-04 | not a failure: the WfP rows ran on the production account | `box-job.sh` sourced `deploy/wfp/reference.env` | #2069 (#2072) |
