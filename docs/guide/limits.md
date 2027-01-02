# Known limitations

This page lists what does not work yet, or works only with care, so you can plan around it before you build. Each item names its issue, where you can follow it or help. The current paths still run: the built-in database option for WordPress sites (WooCommerce on it is [experimental and unsupported](#woocommerce-on-the-built-in-database-is-experimental-and-unsupported-4557)), and the MySQL option for a store and to scale out (pre-alpha: do not run a real shop on it yet). The sb1120 items below are open limits on those paths. See the [guide index](README.md).

**Names on this page.** The built-in database option is `b-dosql`, and the MySQL option is approach A (MySQL through Hyperdrive). An **isolate** is one running copy of the site's code, with its own memory. The figures below are measured per isolate, so this page keeps the word.

## Which tier, and the b-dosql limits

**We recommend the MySQL option** (WfP kind a, or approach A) for a store. We recommend Azure Database for MySQL. You still name the MySQL host; no tool picks one for you. PlanetScale is a supported option: one Cloudflare bill, but slower. It has no triggers, so `OBJECT_CACHE_VERSIONS` is off and a page runs about twice the queries ([#2083](https://github.com/skyphusion-labs/pagefeather/issues/2083), table [#2097](https://github.com/skyphusion-labs/pagefeather/issues/2097)). Its setup: Cloudflare bills the database, and `deploy/onboard/onboard.mjs` makes it ([onboarding](onboarding.md#get-planetscale-through-cloudflare)). Redundancy of PlanetScale: a PS-10 database is one primary and 2 replicas across availability zones, with automatic failover. Azure Burstable has no high availability. The vendor sources and the Azure control run are in [results](../results.md#1837-load-on-azure-eastus-approach-a-control-sprint-azctl1206). This is not a speed claim. With the database in the same region as the Worker, Azure B1ms and PlanetScale served about the same load (same section). Put the database in the same region as the Worker's placement (`PLACEMENT`, [deploy reference](../../deploy/README.md#options)). Measured 2026-12-12 ([#2300 pair](https://github.com/skyphusion-labs/pagefeather/issues/2300#issuecomment-7650106841)): Azure made a mean of 31 statements a request, PlanetScale 62; time per statement was about the same. Older Azure rows in [results](../results.md) stay as dated records.

PlanetScale speed: [results](../results.md), sections "#1706 load on PlanetScale, approach A" and "#1819 load on PlanetScale, WfP kind a", and the "#1738 admin speed" rows.

**Conformance for 0.8.0 (rounds cqjdbq and cqaxnr, 2026-12-25, [results](../results.md), the `#2548` rows with the boxes named below).** Each arm ran once, from a checkout of main (`c7ee6ba5` in cqjdbq, `fad7a247` in cqaxnr), not from the published package. The cause of each failure is not classified here. The [pinned baseline](../../tests/ci/name_baseline.json) gives a class to each name that it lists (by design, known or unstable). The names are in [cqjdbq](../results/failures/cqjdbq.md) and [cqaxnr](../results/failures/cqaxnr.md).
- **Approach A** (`cqjdbqp-b01`): WordPress 103 of 118, WooCommerce 217 of 229, REST API 214 of 214.
- **WfP kind a** (`cqjdbqw-b01`): WordPress 103 of 118, WooCommerce 216 of 229, REST API 214 of 214.
- **WfP b-dosql** (`cqjdbqw-b02`): WordPress 103 of 118. That is one fewer than 0.7.2 (104, box `cq9wyew-b02`). The extra failure is the JPEG upload test. That test is unstable, and it also failed on 0.7.2 on the other three setups. The cause of this failure is not confirmed. ([#3700](https://github.com/skyphusion-labs/pagefeather/issues/3700)). WooCommerce was not run.
- **Standalone Worker, built-in database** (`cqaxnrp-b02`): WordPress 103 of 118. WooCommerce was not run.

**Earlier conformance on a release candidate (rc1212, RC2 main `5c54b93d`, 2026-12-13, Azure MySQL eastus, [results](../results.md#2232-rc2-conformance-on-azure-mysql-paid-window-w5-sprint-rc1212)).** Each arm ran once, on a paid test account, so a LATENCY failure here is not reproduced. The per-test tables are in the [raw README](../results-raw/rc1212/README.md).
- **Approach A:** WordPress 19 of 22, WooCommerce 193 of 229, REST API 214 of 214. The 3 WordPress failures are LATENCY, each with a server request of 2 s or more in its window. Of the 36 WooCommerce failures, 28 are LATENCY (9 of them strict-mode alert failures). No write-loss, memory-reset or PHP-fatal event fell in the arm windows.
- **WfP kind a:** WordPress 22 of 22, WooCommerce 192 of 229 (3 skipped), REST API 214 of 214. Of the 34 WooCommerce failures, 28 are LATENCY.
- **WfP b-dosql:** WordPress 19 of 22, WooCommerce 171 of 229 (8 skipped), REST API 239 of 244 (2 skipped). This tier loses writes after isolate memory resets: see [the measured write-load windows](#woocommerce-on-the-built-in-database-the-measured-write-load-windows-1572-1593-1632).
- **c1 (the container path):** not run. See [what the rc1212 runs did not cover](#what-the-rc1212-runs-did-not-cover).

**Earlier run, and the last PlanetScale measurement (run #2068, 2026-12-09 to 2026-12-10, main `f3622c64`, [results](../results.md#2068-conformance-on-every-tier-sprint-cf1209)).** MySQL is PlanetScale `us-east` with `PLACEMENT=aws:us-east-1`. Each item below is measured, and the limits of each measurement are in that section.
- **Approach A on PlanetScale:** WordPress has a median of 20.5 of 22 over 6 runs (17 to 22), and the REST API passes 214 of 214. Three of the six runs are a control at `5f0eb9b0`. It contains the #2028 and #2029 split steps and tests only the later ones (#2037, #2030, #2038, #2039, #2041). It gave the same spread. The WooCommerce browser suite did not start: its login setup timed out on cold isolate boots. The cause is the per-query cost (about 15 ms) and the query count, about 100 for a post save ([#2083](https://github.com/skyphusion-labs/pagefeather/issues/2083)). The same build on Azure westus2 had a median of 22 of 22. Azure costs the same per query, but it runs with the options cache versions on, so it makes about half the queries. Those versions need database triggers, which PlanetScale does not have.
- **WfP kind a on PlanetScale:** WordPress passes 20 of 22, WooCommerce 184 of 229 and the REST API 213 of 214. Most new WooCommerce failures have a slow request in the window ([#1078](https://github.com/skyphusion-labs/pagefeather/issues/1078)). Five email update-propagation tests read the wrong state with every request answered ([#2086](https://github.com/skyphusion-labs/pagefeather/issues/2086), cause not found).
- **WfP b-dosql did not run in #2068:** its seeds failed with 500. The lazy engine's hot-profile default was the cause. With that default off, every seed passed (wc 162 of 229, wc-api 239 of 244). The fix, [#2089](https://github.com/skyphusion-labs/pagefeather/issues/2089), is closed, and the rc1212 run above did run this tier.

**The built-in database (b-dosql) is for small or simple sites.** In an older run, #1682 (2026-12-04, v0.3.0), WooCommerce passed 82 of 229 on WfP b-dosql, against 219 of 229 on approach A and 196 of 229 on WfP kind a. In run #2068, b-dosql with the hot profile off passed 162 of 229, and the v0.3.0 engine passed 191 of 229 (one run each). These defects are open (checked on GitHub 2026-12-06):
- [#1572](https://github.com/skyphusion-labs/pagefeather/issues/1572): write loss and Durable Object memory resets with WooCommerce.
- [#1570](https://github.com/skyphusion-labs/pagefeather/issues/1570): the engine exceeds the isolate memory limit in the cron alarm path on a big store.
- [#1702](https://github.com/skyphusion-labs/pagefeather/issues/1702): Elementor activation resets the Durable Object; WooCommerce then fatals.
- [#1719](https://github.com/skyphusion-labs/pagefeather/issues/1719): wordfence and wpforms-lite fail on memory.
- [#1714](https://github.com/skyphusion-labs/pagefeather/issues/1714): wordpress-seo activation fails.
- [#1790](https://github.com/skyphusion-labs/pagefeather/issues/1790): complianz-gdpr, duplicator and google-listings-and-ads break a site.

**No temporary tables on the SQLite databases.** On the built-in database (b-dosql), D1 and Bunny Database, `CREATE TEMPORARY TABLE` is refused in all its forms: `$wpdb->query()` returns `false` and `$wpdb->last_error` says "Temporary tables are not supported on this database". Nothing is created, and the request goes on. The MySQL options are not affected ([#5165](https://github.com/skyphusion-labs/pagefeather/issues/5165)).

## What the rc1212 runs did not cover

Dated 2026-12-14 (sprint rc1212, [#2232](https://github.com/skyphusion-labs/pagefeather/issues/2232)). A path with no row is not shown to work, and not shown to fail.

**What passed on RC2 `5c54b93d`, and the limit of each row** (stranger rows on [#1861](https://github.com/skyphusion-labs/pagefeather/issues/1861)):
- **Import into a built-in database site (b-dosql):** PASS ([row](https://github.com/skyphusion-labs/pagefeather/issues/1861#issuecomment-7672228031)). The source site had one active plugin, not two, because a fixture download failed, so an import of two plugins is not measured.
- **WfP kind a install on Azure MySQL:** PASS ([row](https://github.com/skyphusion-labs/pagefeather/issues/1861#issuecomment-7672939459)). This is the install half only. The `site import` half did not run (below).
- **The Free start (built-in database):** PASS ([row](https://github.com/skyphusion-labs/pagefeather/issues/1861#issuecomment-7673759519)). One run. The account is a test account with earlier residents, not a new sign-up, and the macOS lines of step 2 did not run.

**What passed on RC3 `5ea1165c` (2026-12-14, Paid window W6, Azure `rc1212-mysql`), and the limit of each row:**
- **Import into approach A (mysqlimp) with the client load (`A_LOAD_VIA=mysql`):** PASS on the import path ([row](https://github.com/skyphusion-labs/pagefeather/issues/1861#issuecomment-7691088173)). All 12 tables matched (214 rows), and the media, REST facts, logins and theme were equal. One run, on a small source site (6 posts, 3 pages, 1 media file, no plugins), so a store or a large site is not measured. After the import, `wp_posts` had one more row than the source. It appeared after the site served its first requests, and its post type was not recorded.
- **The a2 import (`deploy/import/README.md`, variant a):** the Worker route (`/_sqlimport`) is refused on a standalone `deploy.sh` site before any statement runs, as the README says (the client printed the refusal text; the row did not record the status code). The client route (`A_LOAD_VIA=mysql`) PASSED, with the same checks and limits as the row above ([row](https://github.com/skyphusion-labs/pagefeather/issues/1861#issuecomment-7691381273)). On RC3 the refusal also printed a false warning that the tables had been dropped ([#2504](https://github.com/skyphusion-labs/pagefeather/issues/2504); the fix is [#2505](https://github.com/skyphusion-labs/pagefeather/pull/2505)).

**Not run:**
- **c1 (the container path), conformance:** not run. `tests/conformance/box-job.sh` has no c1 kind. A c1 kind needs a token with Account API Tokens edit, which no broker path carries, a security-reviewed change to the box job's token and host checks, and its own Paid window ([ruling](https://github.com/skyphusion-labs/pagefeather/issues/2232#issuecomment-7681961984)). Follow it in [#2489](https://github.com/skyphusion-labs/pagefeather/issues/2489).
- **c1 install and c1 import, stranger rows:** not run, for the same token reason ([MUST 8 ruling](https://github.com/skyphusion-labs/pagefeather/issues/2232#issuecomment-7669585768)). Follow it in [#2489](https://github.com/skyphusion-labs/pagefeather/issues/2489).
- **WfP kind a `site import` on Azure:** not measured on RC2 or RC3. On RC3 the run reached step 3 of the [WfP import](../../deploy/wfp/README.md) (`site update` with the `IMPORT_*` line) twice and stopped there both times ([b16 and b17](https://github.com/skyphusion-labs/pagefeather/issues/1861#issuecomment-7692209717), [b18](https://github.com/skyphusion-labs/pagefeather/issues/1861#issuecomment-7692848253)). Without `REPLACE_INPUTS=1` the update is refused (the docs now say to set it). With it, the new build goes live and the site check passes, but `site update` ends with exit 1 and records no build inputs: a product defect on kind a, [#2511](https://github.com/skyphusion-labs/pagefeather/issues/2511) (open). Until it is fixed, a later plain `site update` of that site is refused. No page says how to get the site user's login for the load ([#2426](https://github.com/skyphusion-labs/pagefeather/issues/2426), open; a fix is in review as [#2453](https://github.com/skyphusion-labs/pagefeather/pull/2453)).
- **WfP `site import` from a driver-made SQLite file:** not run. No step in this repository makes that file from a stock site; the docs say so ([WfP](../../deploy/wfp/README.md), [import](../../deploy/import/README.md#a-source-that-is-already-sqlite)). Use a MySQL dump. The pi1211 row has the reason ([row](https://github.com/skyphusion-labs/pagefeather/issues/1861#issuecomment-7618732103)).
- **`npx pagefeather` through the WfP and standalone groups:** no rc1212 row on #1861. It needs the released version ([plan](https://github.com/skyphusion-labs/pagefeather/issues/2232#issuecomment-7671327730), item 3 of [#2232](https://github.com/skyphusion-labs/pagefeather/issues/2232)).
- **AWS and Google Cloud MySQL:** Azure is the recommended host, and every rc1212 row ran the Azure branch. `onboard aws` and `onboard gcp` (RDS, Aurora and Cloud SQL, [#2381](https://github.com/skyphusion-labs/pagefeather/pull/2381)) have offline tests only and never ran live ([ruling](https://github.com/skyphusion-labs/pagefeather/issues/2232#issuecomment-7668373375); [setup page](../../deploy/README.md#aws-and-google-cloud-mysql-origins)).

**Open defects from the rc1212 rows** (open on 2026-12-14):
- [#2425](https://github.com/skyphusion-labs/pagefeather/issues/2425): seven import doc defects. For example, on a fresh clone the dry run stops at the version check before it prints the deploy line, and Start here installs no PHP.
- [#2426](https://github.com/skyphusion-labs/pagefeather/issues/2426): the site user's login for `site import` on Azure (above).
- [#2449](https://github.com/skyphusion-labs/pagefeather/issues/2449): five WfP kind a on Azure doc gaps, such as the import client and firewall rule, and what `site remove` and `down.sh` leave behind. A fix is in review as [#2456](https://github.com/skyphusion-labs/pagefeather/pull/2456).
- [#2511](https://github.com/skyphusion-labs/pagefeather/issues/2511) (product): on WfP kind a, `site update` with `IMPORT_*` goes live but records no build inputs and ends with exit 1 (above).

## Open from the sb1120 conformance runs (#759)

The rows are in the results table ([evidence](../results.md)), 2026-11-20 and 2026-11-21. The support matrix summary has the per-tier counts.

### On the MySQL option, a guest product page that was not cached yet was slow (#1277, closed 2026-11-23)

On `cf759hl`, 3 guest product pages on a page-cache MISS took 9 to 12 s at the browser, past the suite's 10 s wait. The render ran in the `Pages` isolate at the visitor's edge, far from the database: about 57 ms per query under load, against about 17 direct.

#1296 rendered a MISS in the placed gateway instead. It was **reverted** on 2026-11-22 because the full wc suite on `cf759hl` (hlm029) found two regressions:
- a cookieless guest copy was served to a request with the WooCommerce cart cookies, so the shopper saw an empty cart (#1328);
- about a quarter of the `Pages` MISS calls stalled about 19 s before the placed render started, and after 15:50Z every guest MISS did. The guest-page timeouts went from 4 to 8 (#1277).

A MISS renders in the `Pages` isolate again, as described above. #1277 and #1328 are both closed (2026-11-23, read on GitHub 2026-12-25). #1277 was closed with #1296 still reverted, so a MISS can still be slow; the work to cut queries per page is in [#1078](https://github.com/skyphusion-labs/pagefeather/issues/1078).

### WooCommerce checkout is slow on the MySQL option (#1218, #1210)

On `cf759hl` at main `822ab24`, 6 of 10 blocks checkout tests missed the suite's 10 s thank-you wait (#1210). The order POST took 9.3 to 11.8 s. The order was placed, and the page then answered 200. A query trace of one guest order showed 404 per-order transient DELETEs, 4.8 s of database time. #1206 added that cost.

PR #1219 fixed that part (#1218, merged 2026-11-21): the engine sends a request's transient deletes as one statement at its end. On one counted order, 352 DELETE statements became 11 (row "#1219 counted probe"). On PR #1219's head, before the merge, 10 of 10 blocks checkout tests passed, and the order POST took 4.8 to 6.8 s (row "wc arm B 3"). The time that is left is database time, about 13 ms a query. That is still a slow checkout, and #1210 is closed.

### WooCommerce admin screens and bulk product edits are slow on the MySQL option (#1078)

On a Hyperdrive store (approach A), WooCommerce admin screens and bulk product edits take seconds, not a fraction of a second. Plan for it if your staff edit many products at once.

**What you will see:**
- **A product save** takes about 2 to 3 s. An unloaded save on `cf759hl` made 118 database queries and took 2.6 s on the server.
- **A batch of 5 new products** took 6.5 s (445 queries). Under the WooCommerce test suite's load, larger product batches took up to 14 s (p95), past a 10 s client timeout.
- **The product edit screen** took about 3 s (64 queries). The other admin and editor screens took 1 to 3 s each.

**Why:** each database query to Hyperdrive costs about 16.6 ms (the median over requests with 20 or more queries; 24.7 ms at p90). The time is that cost times the number of queries. WooCommerce writes each product field on its own, and WordPress has no way to write several fields in one query. So a product save makes about three queries per field. We measured that and checked it in WooCommerce's and WordPress's code. We found no change on our side that cuts the count by enough without risking stale data.

**What it does not affect the same way:** shoppers. Guest storefront pages are served from the page cache, and the checkout has its own item above.

**The evidence:**
- the query ranking from the full suite run: [#1078, the ranking](https://github.com/skyphusion-labs/pagefeather/issues/1078#issuecomment-7083030477);
- the per-request query trace (2026-11-22): [#1078, the trace](https://github.com/skyphusion-labs/pagefeather/issues/1078#issuecomment-7083253110);
- why each candidate fix was rejected:
  - the meta write-through: [#1078, the rejection](https://github.com/skyphusion-labs/pagefeather/issues/1078#issuecomment-7083310006);
  - WooCommerce's write loop and the scoring against the bar: [#1078, the levers](https://github.com/skyphusion-labs/pagefeather/issues/1078#issuecomment-7083327101);
  - the templates-list fix, stopped at its pre-check: [#1078, the templates check](https://github.com/skyphusion-labs/pagefeather/issues/1078#issuecomment-7083356454).

### A database query is cut off after 30 s on the MySQL option (#1359)

On approach A, one MySQL query may take at most 30 s (`DB_QUERY_TIMEOUT_MS`, default 30,000). Set `DB_QUERY_TIMEOUT_MS` to override it (digits only, 1 to 600,000). `deploy.sh`, `deploy/wfp` (kind a) and one-click render it when it is set. Leave it unset and the 30 s default stands. Past the bound, the query fails as a lost connection, and WordPress shows a database error for that request. A statement that passed the bound and may have saved something (a write, `COMMIT`, or text the engine cannot class) can still have run, so the answer to that request is HTTP 500 with `x-write-loss: unknown`. A read and a session statement such as `SET NAMES` save nothing and do not. `BEGIN` and `START TRANSACTION` do not either, unless a transaction is already open, because MySQL then commits it (#4877). With autocommit off, the engine counts a transaction as open, so these two can then also give `unknown` ([#5027](#autocommit-off-on-the-mysql-option-5027)). In three full WooCommerce suite runs, no query came near it: the longest requests are thousands of short queries. The bound exists because a query that never answers holds the isolate's PHP lock, and every later request on that isolate is refused with a 503. **What it covers:** a query that never answers in a request that is still running (for example a Hyperdrive hang). **When the client left (#1359, #4407):** a request whose client left no longer keeps the PHP lock without a limit, where the Worker gets the client's signal. A write that was in flight can then have an unknown result ([#4412](https://github.com/skyphusion-labs/pagefeather/issues/4412)). Tested with unit tests, one live check of the pull request build and four load windows on the merged commit ([#4380](https://github.com/skyphusion-labs/pagefeather/issues/4380)), all on a Workers for Platforms test site with Hyperdrive and MySQL 8.0. Not tested live: a standalone Worker, the end of a run by the next request, an end during `COMMIT`, a streamed answer, direct MySQL. The bound and its reasons are in [the deploy README](../../deploy/README.md#when-a-database-query-does-not-answer-1359).

### Autocommit off on the MySQL option (#5027)

On approach A, Hyperdrive resets the database session after each query that is not in a transaction. So `SET autocommit = 0` does not hold on the server. Pagefeather keeps the setting for the request, for `$wpdb` and `mysqli`, and works with transactions in its place.

**What holds:**
- With autocommit off, Pagefeather sends `START TRANSACTION` before the next query. `ROLLBACK` then removes the writes, and `COMMIT` keeps them. The next query opens a new transaction.
- `SET autocommit = 1` commits the open transaction. After autocommit was off, it also commits a transaction that the plugin opened with `BEGIN`.
- A statement that MySQL commits for (for example `CREATE TABLE`) commits first. When that `COMMIT` fails, the statement is not sent. When the statement itself fails, what Pagefeather opened is committed all the same.

**This is not as in MySQL:** when a request ends normally (also after `exit` or `wp_die()`), Pagefeather commits the transaction that it opened. So a request with no `COMMIT` keeps its writes. When this `COMMIT` fails, the request answers an error, not 200. The same applies to activation, install, the admin password route, WP-CLI and `/_runcron`.
- After a PHP fatal error, a PHP crash or a request that runs out of memory, nothing is committed, and the writes are rolled back.
- A transaction that a plugin opened with `BEGIN` or `START TRANSACTION` is not committed. With no `COMMIT`, it is rolled back.
- An operator command (for example `POST /_pf/wp-cli`) can end with its transaction open. The next command, page request or cron run rolls it back (#5109). When a `COMMIT`, `ROLLBACK` or `BEGIN` of a command fails and the transaction is still held, the engine refuses each later write of that command, until a `ROLLBACK` or a `COMMIT` works.
- When a `mysqli` object that turned autocommit off is closed or destroyed while PHP runs, Pagefeather commits and turns autocommit on again. The object shares one database connection with `$wpdb`, so this also keeps the writes of `$wpdb`. There are two exceptions. In a shutdown function and later, nothing is sent, and the end of the request decides. In a transaction that the plugin opened, nothing is sent, and the transaction stays open. After such a `close()`, autocommit stays off until the plugin sets it or the request ends.

**Limits:**
- `SELECT @@autocommit` still reads 1. Do not use it to test the setting.
- The value must be a literal (`0`, `1`, `ON`, `OFF`, `TRUE`, `FALSE`). With any other value, for example a variable, Pagefeather does not know the setting. It opens no transaction, so each write is kept at once. A transaction that Pagefeather opened before is committed. Use `BEGIN` if you need a rollback.
- When a `SET autocommit = 0` with a literal value fails, a transaction that is open stays open. Later writes go into it. A normal end commits it only if Pagefeather opened it.
- When autocommit was off and a `SET autocommit = 1` fails, the result depends on the `COMMIT` that Pagefeather sends first. If the `COMMIT` works and only the `SET` fails, the transaction is committed. If the `COMMIT` fails, the `SET` is not sent and the transaction stays open. After a deadlock or a full lock table, MySQL rolls it back. When autocommit was never off, a failed `SET` commits nothing.
- In a transaction that the plugin opened, Pagefeather does not know whether a failed statement such as `CREATE TABLE` committed. It keeps the transaction as open. This is right for some errors, for example a syntax error. For others, for example a table that already exists, MySQL has committed. The later writes of that request are then kept at once, and `ROLLBACK` does not remove them.
- Pagefeather does not see a `COMMIT` or a `CREATE TABLE` inside a stored procedure or a prepared statement. The writes after it are kept at once.
- In an XA transaction Pagefeather sends no `START TRANSACTION`. With autocommit off, send `XA START` first, or right after a `COMMIT`. After a statement that reads no table, for example `SELECT 1`, MySQL alone accepts `XA START`, but with Pagefeather it does not. XA was tested on MySQL 8.4 and not through a live Hyperdrive. It is not known if Hyperdrive keeps one connection for an XA transaction.
- A fatal error that leaves PHP with exit status 0 is not seen, and the writes are committed. An example is a fatal error inside a shutdown function that runs after the script ended.
- A `mysqli` object that only a function holds is destroyed when an exception leaves the function. That commits, also when the exception then ends the request.
- A timed cron run hands mail to its queue while PHP runs. A failed `COMMIT` does not take that mail back.
- A transaction holds one database connection until it ends.
- If the connection is lost in a transaction, each later query in that request fails. This is for the default MySQL client. With `A_CLIENT=mysql2`, this holds after a query timeout in a transaction that Pagefeather opened. After other connection losses, a later query can run on a new connection, outside the transaction, and is kept at once.
- A `START TRANSACTION` that gets no answer can give `x-write-loss: unknown`, although no write was open.

**Direct MySQL** (no Hyperdrive) keeps the session, so autocommit off behaves as in MySQL: Pagefeather adds no transaction, and a request with no `COMMIT` keeps nothing. Closing or destroying the `mysqli` object sends nothing.

A site that never turns autocommit off sends the same queries as before. Tested against MySQL 8.4 with test stand-ins for Hyperdrive and the Worker. Not tested through a live Hyperdrive, on a live Worker, or on live direct MySQL.

### A request can wait behind a canceled MySQL run (#4407)

On the MySQL option (approach A), if a client disconnects and the run
does not stop, the runtime ends it 25 s after cancellation. The queue
then continues. This timer does not apply to Durable Object runs.

In [one load test window](https://github.com/skyphusion-labs/pagefeather/issues/4380#issuecomment-8023214261)
with 100 clients on Workers for Platforms, approach A and Azure MySQL,
the longest wait was 48 s. The test used the uncached route and a 150 s
client timeout. No request that stayed connected failed. A client or
proxy with a shorter timeout can still give up.

### A database user capped at 20 connections gives errors above about 60 clients (#2583, #2549)

On approach A, one request holds one database connection while PHP runs. If the database login is capped at 20 connections (the c20 tier of the sprint mr1214 runs), a request that finds the cap full cannot get a connection. **Measured** (sprint mr1214, box w4, guest cells; #2549, #2583): at 100 clients, 3 to 10 % of requests failed on c20, and Azure counted up to 2,083 aborted connections in one window. On the same box, head and client, a login capped at 100 connections (c100) had 0 errors in 16,382 requests and 0 aborted connections. On c20, the wait for a connection was about 90 % of the p95 time. Errors began at about 60 clients. Treat 60 concurrent clients as the ceiling for a 20 connection login.

**What the Worker does now (#2583).** A connect that finds the cap full waits one bounded time, 3 s (`CONNECT_MS` in [runtime/connector.mjs](../../runtime/connector.mjs)), or is refused by the server (MySQL error 1040, 1203 or 1226). Then it fails at once with a named error (`database connection cap reached`, or `connect timed out after 3000 ms (database connection cap full or unreachable; not retried)`) and logs a `connect-capped` or `connect-timeout` line. The request answers the named retryable 503, as for any failed connect. Before this change a full cap was retried once at once, so the worst wait was 6 s and every refused request put a second connect into the queue. A lost network connection is still retried once. This is a bounded failure, not more capacity: the requests above the cap still fail.

**The default now (#2583).** A site that `onboard azure` makes gets a user capped at 70 connections and a Hyperdrive config with `origin_connection_limit` 60, from one file, so Hyperdrive waits for a free connection instead of being refused. `site_db.py create` refuses a cap that would take the server's total past `max_connections`; a B1ms server (171) holds 2 such sites. Sites made before #2583 have a cap of 20; raise one with `site_db.py cap` (same page). The numbers, the reasons and what is not measured are in [deploy/azure-mysql, Connections per site](../../deploy/azure-mysql/README.md#connections-per-site-2583).

**What to do.** Above about 60 concurrent clients, use a database login with a higher connection limit, such as the 100 connection login (c100) that ran clean at 100 clients, and keep the limit at or below your plan's Hyperdrive origin connections ([cost.md](cost.md): about 100 per configuration on Workers Paid). Count `connect-capped` and `connect-timeout` lines in Workers Logs: any count above 0 means the cap is too low for your load. What is not measured: a login between 20 and 100, and more than 100 clients on c100.

### At 100 clients, 12 requests waited more than 30 s with no placement hint, in one run (#4353)

This is one run, on 2026-12-23, so it is not a rate. A test harness (not the released package) served the WordPress home page of a standalone site to 100 clients for 25 s, through Hyperdrive to Azure MySQL in East US. The client was in Chicago and stopped each request at 30 s.

With no placement hint (Cloudflare's default placement), the client sent 1,309 requests. 1,297 answers were valid. 12 requests had no answer within 30 s. For the valid answers the p50 was 0.7 s, the p95 13.7 s, the p99 27.4 s and the slowest 29.6 s.

The other arm set the placement. It has no result at 100 clients, because the run stopped at the failed window. At 50 clients, in two passes, the slowest request was 11.8 s and 16.7 s with no hint, and 4.1 s and 3.9 s with the placement set. Why a request waited so long is not known ([#4353](https://github.com/skyphusion-labs/pagefeather/issues/4353)).

### Order emails on the MySQL option were late (#1215, fixed)

WooCommerce queues each order email. The approach A cron alarm ran those actions 12 to 122 s later, on `cf759hl` at main `822ab24` (row "wc email wait"). The suite polls for 30 s, so a send could miss that poll. A second miss on that run was the harness (#1216; PR #1217 fixed it, merged 2026-11-21).

PR #1224 fixed the delay (#1215, merged 2026-11-21): a queued email wakes the cron within seconds. On its head, before the merge, all 13 email actions ran 2 to 11 s after queueing, and order-emails passed 6 of 6 (row "wc arm B 4"). The 8 failures on that run are email-editor latency (#1078), not the queue. The focused run measures ordinary order email. The time to drain a burst remains open in #1120.

### The WooCommerce "development version" admin notice (#1221)

#1221 is closed. PR #1227 fixed it (merged 2026-11-21): the build now keeps the files that WooCommerce probes, so PHP sees them. A live check on `cf759p` after the merge found the notice on 0 of 3 WooCommerce admin pages, against 3 of 3 before (results.md row "#1227 live"). That is a live check, not a suite run: no conformance suite row tests the notice.

<a id="woocommerce-does-not-install-on-workers-free-2178"></a>

### WooCommerce on Workers Free with the pack store (#3212)

On 2026-12-19 a shell deployment on Workers Free activated WooCommerce and completed eight test orders (PR head `0fb2c1f4`, [Free store run](../results/runs/3212-woo-shop-free.md)). The standalone CLI also defaults the pack store on for Free. This run used `deploy.sh`, so it does not measure an npm install. The pack store reduces fetches. It does not remove the memory and write-loss limits (#1572). WooCommerce on the built-in database is [experimental and unsupported](#woocommerce-on-the-built-in-database-is-experimental-and-unsupported-4557). Use MySQL on Workers Paid for a store.

**Before the pack store (#2178, closed).** Workers Free allows 50 subrequests for each request. Every OPcache pack fetch is one subrequest (`runtime/remote-packs.mjs:17-18`). A WooCommerce activation or a cold page needs 57 to 123 fetches (first `GET /` after activation: 123 fetches, 57 distinct packs). A refused fetch on a lazy-body file is a PHP fatal, "Cannot load the body of ..." (`engine/opcache/pf-lazy-bodies.patch:1340`). Plain WordPress needs few fetches and works on Free. That build needed Workers Paid for WooCommerce. The count was measured locally under `wrangler dev` on main `7776f8ef` with the cap set to 50 (`REMOTE_FETCH_CAP=50 SITE_FETCH_CAP=50`; workerd does not enforce Free's limits, so this models the count, not the platform's refusal). The live Free platform shows the same error family: fi1211 run free2 on `b7fc7545` ([#2178 comment](https://github.com/skyphusion-labs/pagefeather/issues/2178#issuecomment-7600210593), [root cause](https://github.com/skyphusion-labs/pagefeather/issues/2178#issuecomment-7613796717)). Holding the packs in memory would cost about 17 MiB for each isolate against the 128 MiB limit, and Paid sites would pay it too, so this is a limit and not a fix (ruling on [#2199](https://github.com/skyphusion-labs/pagefeather/issues/2199#issuecomment-7613825747)). That run did not measure memory on Free, checkout and add to cart under the cap, and the same fatal on Workers Paid.

The first live measurement of this limit, from the fi1211 stranger run: on the built-in database option on Workers Free, WooCommerce did not activate: a deploy with `WOO_ACTIVE=1` failed after 442 s with the PHP fatal "Cannot load the body of ActionScheduler::init()" in 4 tries, and a second run named `WC_Plugin_Api_Updater::load()`. Activating from wp-admin gave a 500, `/shop/` gave a 500, add to cart gave a 500, and checkout redirected to the cart. A plain WordPress site on the same box served `/` with 200 (219 s and 256 s deploys). Source: the fi1211 stranger run, main d9360b24, rows on #1861 and #2178. Seen on a 2 vCPU, 2 GB box; whether Workers Paid shows the same fatal was not measured. That run predated the pack store.

**The pack store (#3176, #3212), on by default on Workers Free.** `deploy.sh` turns it on for a built-in database site (`VARIANT=b-dosql`) when the plan is Free or cannot be read, and leaves it off on Paid; `PACK_STORE=on` or `PACK_STORE=off` always wins, and the deploy prints which default it chose and why. On live Free with the store off, WooCommerce never activated, and with it on the most any request used was 7 subrequests (#3196). That count is from cold pages after the activation had filled the store, not from a first load with an empty store; the fetch count of the activation request was not measured. With the store on, a built-in database site copies each pack it fetches into its own Durable Object storage, once, after the length and SHA-256 check. A later boot reads the pack from storage: that read is not a subrequest and takes none of the fetch cap. Measured locally with the cap at 50 (main `95fc3a85`, build `95fc3a856f59-dirty-e43d4cb15-wooprimed`, wrangler 4.107.0, workerd 1.20260701.1): with the store off, 4 of 4 activation tries failed in each of 3 runs; with it on, activation passed on the first try in each of 3 runs, and a cold WooCommerce page took 0 fetches against 256. The store does not lower memory: the packs still sit in the isolate while PHP reads them (about 66 MiB of wasm for a cold WooCommerce page, with the store on or off). It needs a Durable Object, so it does nothing on approach A or kind a, where the switch logs why it stayed off. A full copy of this build is 22.78 MiB in 115 parts; the store keeps at most 2 builds and 256 MiB (`PACK_STORE_MAX_MIB`). The local run did not measure the live Free platform (workerd does not enforce its limits), storage latency in a deployed object, and the rows billed. See the #3176 comment for the numbers. **Two costs of the default.** First, when the plan cannot be read the store is turned on, so a Paid account that cannot be read gets it too, and on Paid the stored packs are billed as Durable Object storage (up to 256 MiB by default); set `PACK_STORE=off` on the deploy to avoid that. Second, a site that moves from Free to Paid and is deployed again with `PACK_STORE` unset gets the store off, but the packs it stored stay in its Durable Object storage, unread and still billed, because nothing deletes them when the switch is off. Keep them with `PACK_STORE=on`. There is no command that drops only the packs: `destroy.sh` removes the Worker and the Durable Object with it, and the built-in database lives in that object, so it is for a site you mean to remove (pagefeather#3223). On Free, the first PHP page after a deploy or an evict can return 500 or 503 (a Durable Object memory reset, #1572, #3294) whether the store is on or off; later pages pass ([run file](../results/runs/3212-pack-store-memory-free.md)).

**After a restore to a new site (#5000).** `pagefeather worker restore` puts the site in a new standalone Worker with a new Durable Object, so its pack store is empty. On Workers Free, the first WooCommerce pages after the restore can answer 500 ("Cannot load the body of ..."). The first WooCommerce page needs about 67 fetches, and the plan allows 50 subrequests for each request. The store keeps the packs that were fetched, so a later request passes. We saw this in 1 of 6 live restores with full logs on 2026-12-29 (kx3 to kx8): run kx8 gave three 500 answers, and the next request answered 200. Two earlier restores (kx1 and kx2) gave the same answers, but their logs were cut, so the same cause is likely there and not proven. We did not test this case on Workers Paid (the limit is 10,000), or a restore of WordPress without WooCommerce ([#5000](https://github.com/skyphusion-labs/pagefeather/issues/5000#issuecomment-8202434216)).

### WooCommerce on the built-in database is experimental and unsupported (#4557)

**100 shoppers: no result.** In the #3828 trials (2026-12-24), the 100 shopper case on the built-in database gave no result: the driver stopped before any checkout, and the cause is not known ([#4544](https://github.com/skyphusion-labs/pagefeather/issues/4544); [rows](../results/runs/3828-woo-trials.md)).

WooCommerce on the built-in database (b-dosql) is experimental and unsupported. For a store, use MySQL. There are two reasons:

1. Its write-loss defects are open ([#1572](https://github.com/skyphusion-labs/pagefeather/issues/1572), [#1022](https://github.com/skyphusion-labs/pagefeather/issues/1022)).
2. One site runs one PHP request at a time. We want parallel requests to be solved and proven first ([#3793](https://github.com/skyphusion-labs/pagefeather/issues/3793)). This reason ends when the cause of the failed writes in the [#3819](https://github.com/skyphusion-labs/pagefeather/issues/3819) trials is known, or when trials show that parallel requests are safe.

This decision is about a store. It does not change plain WordPress on the built-in database.

### WooCommerce on the built-in database option: the site resets under heavy load, a tracked limit (#1022)

#1022 is open. WooCommerce on the built-in database is [experimental and unsupported](#woocommerce-on-the-built-in-database-is-experimental-and-unsupported-4557). Any store should use approach A on Hyperdrive. On b-dosql, WooCommerce runs PHP in one Durable Object per site. Under load, that object's isolate runs out of memory and the platform resets it: "Durable Object's isolate exceeded its memory limit and was reset." A write in flight on that isolate can be lost (`x-write-loss`), and the client can see "Network connection lost."

**Measured counts.** These come from `cf759a` (WfP, WooCommerce active, engine defaults, `OPCACHE_MC` 64), counted with `tests/load/reuse_score.py` at ddf83b2e (`platform_deaths`: distinct isolates, the death text in any field; a line's request is its `$metadata.requestId`). Lost writes are `write-loss` lines.

| window | requests or tests | isolates that died of memory | lost writes | other |
|---|---|---|---|---|
| `reuse_run.py` load, main 56f44937, 2026-11-22 (E3's control) | 328 server requests (perf lines) | 14 (43 per 1000 server requests) | 16 (49 per 1000 server requests) | 61 new isolates per 1000 server requests |
| wc suite, the same build and session | 113 expected, 110 unexpected, 6 skipped | 110 | 88 | 18 "Network connection lost.", 24 php-fatal |
| wc suite, main a85fe3db (E1's control) | | 55 | 47 | 17 "Network connection lost.", 15 php-fatal |

The engine code on this path was the same in both suite windows, and they gave 55 and 110 deaths. One suite window is noisy, so the load harness is the measure of record.

**Where the memory goes.** In E3's 23 death isolates, the last completed request held a WebAssembly heap of 103 to 116 MiB (median 112). The write ceiling is 117 to 119 MiB (see the three figures below).
- **OPcache:** its shared memory is 64 MiB on a store, reserved before the first request.
- **Not boots:** 22 of the 23 deaths came on a warm request, not on a boot.
- **The JavaScript inflate burst:** under 2 MiB on those requests.
- **Not measured:** the rest of the JavaScript heap. The platform gives no reading.

**What was tried.** Each lever had its bars set before its data (#1022).

| lever | result |
|---|---|
| Reuse the WebAssembly memory across a recycle (`PHP_MEMORY_REUSE`; the A/B and E1) | FAIL: deaths and lost writes rose; 76% of E1's deaths came 5 to 7.5 s after a reuse reboot |
| One reused inflate buffer (`LAZY_ARENA`, E3) | FAIL on deaths: 9 against 14, where the bar was half. It is a large latency gain (guest p95 0.38x), parked as E4. Since hb1202 (#1607) it is ON by default, with the AST cache gate (#1604): alone each left the dashboard's isolate churn (arena 36 of 36 warm loads, the gate 7 of 8 and 8 of 8), together 2 of 8 and 0 of 8 |
| Smaller OPcache, 32 MiB (E5) | stopped at its local pre-check: the heap high-water was higher than at 48 MiB |
| A smaller boot file set (#1253) | closed: the file set is what WordPress and WooCommerce include; the engine already holds only what PHP opens |
| OPcache 48 MiB on a store (E6) | queued as the last option. See #1022 for the pass criteria |

**Client told against database read, on v0.2.0 (2026-11-28).** `tests/load/readback_rounds.py` (new): 10 rounds, each with 4 logged-in editors in parallel doing `post-new.php`, a REST draft save and a REST update (12 steps a round). After each round it exports the object's own SQLite (`/_dbexport`) and looks for every marker the client was told about. A step the client was told succeeded and that is absent is a LOST WRITE. Build `6106f93805ae-e187d5fa1-wooprimed`, throwaway b-dosql site with WooCommerce active and the pinned sample store, workers.dev, Paid account.
- **Lost writes:** 0 in runs 4 to 8 (5 runs, 50 rounds, 600 steps). Run 3 was 0 in 9 rounds (round 10's export failed before the harness retried). Run 2 had one round with 4 `post-new.php` steps that showed no auto-draft row; its export was not kept, so that round is **unresolved, not zero**. Run 1 is void (no check for a cut-off export).
- **The reset still happens, honestly:** run 6, round 7: 2 saves answered 500 with `x-isolate-reset: memory` and `x-write-loss`. Both are absent from the database (the client was told they failed). Largest `x-wasm-mib` in any run: 110.
- **Read this as:** a light workload (4 editors, one site, no WooCommerce suite) on a fresh isolate. It does not clear the limit. The wc suite and the 4-editor load in the table above still show the deaths.
- **`/_dbexport` itself fails under this load:** it answered `{"error":"Network connection lost."}` instead of the end line. Runs 6 to 8: 3 of 36 attempts (8.3%). Runs 4 and 5: 1 each (attempts not counted); run 3: 1. The harness retries; it never counts a cut-off export as a read.

E6 is the last lever on this path. After it, the work moved to the Hyperdrive tiers.

### WooCommerce on the built-in database: the measured write-load windows (#1572, #1593, #1632)

This section moved here from the README on 2026-12-04 (#1686), word for word. The live table is in [results](../results.md) (rows `#1572 limit`).


On the built-in database (b-dosql) with WooCommerce, a write-heavy request can still make the platform reset the Durable Object. The request then fails with a visible 500 (a `skyphusion_write_loss` answer that says what may have been saved). It does not answer success over a write that was lost; the tests that hold that line are in [#1582](https://github.com/skyphusion-labs/pagefeather/pull/1582).

**What to use it for.** The built-in database is for WordPress sites. WooCommerce on it is [experimental and unsupported](#woocommerce-on-the-built-in-database-is-experimental-and-unsupported-4557). Any store should use the MySQL option. This is the project's decision (2026-12-24). It replaces the decisions of 2026-12-02 and 2026-12-18.

**What the sprint head (main `16ba925f9a0b`, [#1593](https://github.com/skyphusion-labs/pagefeather/issues/1593)) changed.** In the three windows below, no isolate memory reset happened, and 46 of 48 batch writes answered ok (the three main windows before it: 38 of 48; not a like-for-like pair: the new windows ran 3.3 minutes, not 4.5 to 5.5, on a newer main, with one extra `site update` before window 1, and not all of the seed's images loaded). On a store with 900 orders, the three admin screens (dashboard, orders, products) measured warm, boots included, 36 loads each, have a p50 of about 1 s and a p95 under 5 s (the `#1593 item 4` rows in [results](../results.md); the document request only, not a browser's full load). At the v0.3.0 freeze head (main `bc039be`, [#1632](https://github.com/skyphusion-labs/pagefeather/issues/1632), the `#1632 item 7` rows) the same three screens, warm, 36 loads each, have a p50 of 1.1 to 1.4 s and a p95 of 1.4 to 2.2 s; 2 of those 108 warm loads got no answer (client exceptions, one after 123 s).

**What is still true.** The first 50-product batch of a window failed in 2 of the 3 windows, each time with a storage reset (the second 50-product batch passed). A runtime that boots on every load (the cold worst case) has a p50 of 3.4 to 3.8 s on those screens, and 5 of 108 cold loads failed. At the freeze head `bc039be` a cold load has a p50 of 3.9 to 4.05 s and a p95 of 4.4 to 4.75 s, and 4 of 108 cold loads failed (one 500, three 503, two of them after about 59 s). A booted WooCommerce runtime sits near 80 MiB of wasm and a request takes it to a peak of 95 to 110 MiB, close to the platform's memory wall. A retired runtime beside a new boot can stack past that wall ([#598](https://github.com/skyphusion-labs/pagefeather/issues/598)), and a boot beside a retired runtime can fail its first INSERT with the memory-limit error ([#1616](https://github.com/skyphusion-labs/pagefeather/issues/1616)). The no-memory-reset result is for the three windows only: the seed on the same fresh site met a memory-labelled reset on an image upload ([#1617](https://github.com/skyphusion-labs/pagefeather/issues/1617)), and the hb1202 throwaway logged 41 platform memory-limit events in 14 hours, all in the cron leg (`PhpRuntime.alarm`, [#1570](https://github.com/skyphusion-labs/pagefeather/issues/1570); counted in [#1593](https://github.com/skyphusion-labs/pagefeather/issues/1593#issuecomment-7337178909)). The lazy-body engine does not help on this workload ([#1564](https://github.com/skyphusion-labs/pagefeather/pull/1564) stays held). **What the last throwaway test (2026-12-02, main `0980b0f`) showed.** Four clients wrote to a WooCommerce store at the same time for 8 minutes per run. One client sending one request at a time lost 0 of 69 writes, so the losses need concurrent requests. Of the requests that started with the PHP runtime below 100 MiB of wasm, 0 of 110 lost a write in one run and 1 of 125 in another; losses came at 101 to 115 MiB. Three remedies did not help (one run each): keeping the memory across a runtime restart (`PHP_MEMORY_REUSE`) lost more writes, 15 of 330 against 8 of 348; a time limit on the wait queue (`PHP_QUEUE_SHED_MS` 3000) shed 7 requests and the lost-write events did not fall, 20 against 12; a cap of 2 waiting requests answered 503 to 44 requests and left 12 lost-write events, the same as without it. The rows are in [#1632](https://github.com/skyphusion-labs/pagefeather/issues/1632). A store should use the MySQL tiers. Pagefeather is pre-alpha: test with it, and do not run a real shop on it yet. The measured windows:

| Window | Plan | Date (UTC) | Batch writes answered ok | write-loss events | Isolate resets |
| --- | --- | --- | --- | --- | --- |
| main 140 window 1 | Paid (WfP, b-dosql) | 2026-12-01 | 10 of 16 | 6 | 6 |
| main 140 window 2 | Paid (WfP, b-dosql) | 2026-12-01 | 16 of 16 | 0 | 0 |
| main 140 window 3 | Paid (WfP, b-dosql) | 2026-12-01 | 12 of 16 | 4 | 5 |
| lazy engine window 1 | Paid (WfP, b-dosql) | 2026-12-01 | 2 of 16 | 14 | 5 |
| lazy engine window 2 | Paid (WfP, b-dosql) | 2026-12-01 | 0 of 16 | 16 | 4 |
| lazy engine window 3 | Paid (WfP, b-dosql) | 2026-12-01 | 1 of 16 | 15 | 8 |
| sprint head window 1 | Paid (WfP, b-dosql) | 2026-12-02 | 16 of 16 | 0 | 0 |
| sprint head window 2 | Paid (WfP, b-dosql) | 2026-12-02 | 15 of 16 | 1 | 1 |
| sprint head window 3 | Paid (WfP, b-dosql) | 2026-12-02 | 15 of 16 | 1 | 1 |

One window is 16 batch product creates on one throwaway site. Run #1572. Build ids, the protocol and the raw lines: [results](../results.md).

**Newer run, 2026-12-13 (rc1212-b13, RC2 main `5c54b93d`).** On WfP b-dosql with WooCommerce, writes are lost after Durable Object isolate memory resets. The WooCommerce suite passed 171 of 229. Of its 50 failures, 25 have a write-loss event in the test window and 3 have a 5xx in the test error. In the arm windows, write-loss events were 3 (wp), 28 (wc) and 2 (wc-api), and isolate memory resets were 11 in wc and 2 in wc-api ([results](../results.md#2232-rc2-conformance-on-azure-mysql-paid-window-w5-sprint-rc1212)). The same run counted 14 `frame-recover` events with an open frame, where rows were undone ([rc1212 checkpoint 13](https://github.com/skyphusion-labs/pagefeather/issues/2232#issuecomment-7681828972)). This is the open class of [#1572](https://github.com/skyphusion-labs/pagefeather/issues/1572) (also [#1022](https://github.com/skyphusion-labs/pagefeather/issues/1022) and [#1570](https://github.com/skyphusion-labs/pagefeather/issues/1570)); no new issue was filed. It is one run with no repeat. Use the MySQL option for a store.

#### Conformance notes for this tier (from the README, 2026-12-04)

These notes are dated 2026-12-04. The 2026-12-13 paragraph above reports a later run: wc passed 171 of 229, wc-api 239 of 244, and write loss is still open.

- **Built-in database (b-dosql)** loses writes under the WordPress suite ([#1570](https://github.com/skyphusion-labs/pagefeather/issues/1570), [#1572](https://github.com/skyphusion-labs/pagefeather/issues/1572)). The WooCommerce suites now run to the end on b-dosql, but the result is not stable because of the memory limit ([#1572](https://github.com/skyphusion-labs/pagefeather/issues/1572)): the REST API suite (wc-api) passed 193 of 244 in its one run, and the WooCommerce suite (wc) passed between 49 and 110 of 229 across three runs on the same product code. Use the MySQL option for a store. The table above is run #1558. Newer runs on this tier (v0.3.0 product code, the sample store loaded, runs wc1202s, wc1202w, wc1202k and wc1202g) passed 18 to 20 of 22 in the WordPress suite across four runs; the failures were memory resets, the accepted limit below ([#1572](https://github.com/skyphusion-labs/pagefeather/issues/1572)). In the three runs that measured WooCommerce, wc passed 110, 49 and 60 of 229 (wc1202w, wc1202k, wc1202g). wc-api ran only in wc1202g; in the other two it did not run, because of a harness defect ([#1672](https://github.com/skyphusion-labs/pagefeather/issues/1672)) and a store reset that lost a write ([#1676](https://github.com/skyphusion-labs/pagefeather/issues/1676)). The rows are `#1632 wc1202s`, `#1632 wc1202w`, `#1632 wc1202k` and `#1632 wc1202g` (WfP b-dosql) in [results](../results.md); they are not in the table because the table holds one run.

### Cold-first-write failure after a runtime retire, and what was measured at line 140 (#1616, #598; wc1202, 2026-12-02)

#1616 and #598 are open. This is a bounded limit, not a fix.

- **The cause, for the retire paths.** A runtime that is retired (recycle, or a forced low line; `/_evict` too until #3294) keeps its WebAssembly memory (about 95 MiB) until the garbage collector frees it. The next boot in the same isolate allocates a second memory and the isolate hits its limit. Measured on a throwaway site at main 0980b0f with the memory ledger on: all 5 cold writes that failed started with one retired memory live (94.9 to 97.2 MiB); the 3 that passed started with none. With `RECYCLE_WASM_MIB=90` and reuse off, 8 of 8 writes after a recycle failed; with `PHP_MEMORY_REUSE=on`, 0 of 24.
- **Why reuse is not the default.** The levers table above records it as a FAIL under the wc load. The shipped-line A/B agrees in direction. At `RECYCLE_WASM_MIB=140`, 4 parallel clients, 8 minutes each: reuse off, 8 of 348 writes failed (12 `write-loss`, 22 boots); reuse on, 15 of 330 (15 `write-loss`, 27 boots), with 11 of 25 loss lines within 10 s of a reuse reboot. One run per arm, so this is direction, not proof.
- **What the shipped line loses.** Of the 12 losses at line 140 with reuse off, 2 started beside a retired memory and 10 did not. Those 10 are a warm single runtime at 101 to 111 MiB at request start. A single sequential client lost 0 of 69 writes, so the loss needs concurrent requests. Heap growth inside a request is small (median 0, max 4.3 MiB).
- **What to do.** Use approach A on Hyperdrive for a store. Pagefeather is pre-alpha: test with it, and do not run a real shop on it yet. On b-dosql, keep concurrent writes low. `PHP_MEMORY_REUSE=on` removes the retire-path failure and costs more losses under load; set it only for a site that retires often and is lightly loaded.
- **Not measured.** The JavaScript heap beside the wasm memory; a continuous peak inside a request.
- **`/_evict` no longer retires (#3294, measured locally on workerd 2026-12-19).** `ctx.abort()` resets the object, not the isolate, so `/_evict` now keeps the runtime: on a new build the object comes back in the new version's isolate, and on the same build the kept runtime is already the current code. Before the change, the first page after an idle evict started with 2 live memories (one retired, 70.9 MiB); after it, 1 and 0 retired. It does not reset the object under a live PHP run (that used to strand the PHP lock for about 60 s and shed a 503), with one exception: a run that is still running at the 10 s bound. It answers 200 at once and drains. Page requests that arrive during the drain answer a retryable 503 (`retry-after: 1`, `x-pf-evicting: 1`) and run no PHP. The abort runs when no PHP run is queued or running, and at the latest 10 s after the evict (logged `evict-abort` with `why: bound`), so a run that does not end cannot hold a deploy; that run is reset with the object. No cron leg starts during the drain (it runs at the next alarm). An operator `/_*` run (an install, an export) is not refused: the drain waits for it, up to the bound. A run the stuck-run bound ends no longer counts for the drain. The drain flag also expires 15 s after the evict, so a reset by another path cannot leave the object refusing pages. `x-pf-evict-drop: 1` keeps the old drop for a throwaway probe that needs a fresh runtime on the same build, and carries the same retire risk. The recycle, crash and origin-change drops (#598) are not changed.

### Four experimental store writes returned HTTP 500 (#3819)

In the first sustained eight-product repeat, two standalone savepoint requests returned HTTP 500. On Workers for Platforms, a commit and an abort also returned 500. No later valid read showed any of the four versions. That observation cannot tell us which writes took effect.

On 22 December the replay validated all 6,149 writes across ten windows. No write returned 500. Four windows still failed the full history check because [105 reads lacked the required reader evidence](https://github.com/skyphusion-labs/pagefeather/issues/3989).

On 23 December a longer load on a test Worker found two leaks in the PHP engine. Each one makes requests fail with HTTP 500:

- **Memory.** Each request leaves some PHP objects in memory. Cloudflare can then reset the Worker's isolate for its memory use, and the requests that wait in it fail.
- **Open files.** Each request leaves two files open. PHP can have 4,096 files open, so after about 2,040 requests every later request on that PHP runtime fails.

Pagefeather now replaces a PHP runtime when it has 3,072 open files. The fix for both leaks is a new engine build ([#4234](https://github.com/skyphusion-labs/pagefeather/pull/4234)). That engine is now the default. Until a site runs it, the memory leak stays.

Later on 23 December we ran the trials again with that engine, the current runtime and the reader code that is not on main yet (draft [#3797](https://github.com/skyphusion-labs/pagefeather/pull/3797)). All 4,097 writes passed on both paths. Two of the ten windows failed the full history check, because 87 reads lacked the reader evidence. See the [trial record](../results/runs/3819-main-trials.md).

**What we do not know:** if one of these leaks caused the four failures of the first run. Its logs no longer exist. So [#3819](https://github.com/skyphusion-labs/pagefeather/issues/3819) stays open. It does not block the 0.8.0 release. Check the stored result before you repeat a write that failed. See the [replay record](../results/runs/3819-writer-replay.md).

### Parallel REST reads can fail on the built-in database option (#1042)

#1042 is open. Parallel REST reads answer 503 with `x-sql-failure`. The same wc rows count that class: 2 tests on Paid DO, about 6 on WfP. No later wc row has re-run those tiers.

**Re-measured on v0.2.0 (2026-11-28), not reproduced.** `tests/load/parallel_reads.py` (new) sends parallel logged-in REST reads (users/me, taxonomies, types, posts, settings, categories, a product search) and compares each 200 with the same route read once on a quiet site. Build `6106f93805ae-e187d5fa1-wooprimed`, throwaway b-dosql site, WooCommerce active, the pinned sample store.
- **12 readers, 10 rounds:** 0 failed, 0 without an answer. (One route, `wc/v3/products`, differs on every read, so it was dropped: the instrument was wrong, not the site.)
- **16 readers, 10 rounds, no writers:** 0 failed, 0 different. **16 readers with 4 editors saving drafts at the same time, 10 rounds:** 0 failed, 0 different. That is 160 reads with writers.
- **What this does not show:** the wc suite's load on an isolate near the memory line. The one 503 that earlier tails traced to its error was `Network connection lost.` (the platform dropping the object's storage link; a read, so nothing was lost). The same error cut `/_dbexport` off in 3 of 36 attempts in the #1022 readback runs. The limit is that a read can answer 503 when the platform drops the object; it is honest and retryable.

### Uncached requests can queue or fail on the built-in database (#3668, #3815)

Each site sends uncached PHP work to one Durable Object. It runs one PHP request at a time. At 100 clients, the median uncached response took 32.2 s on Workers Paid and 32.9 s on Workers for Platforms (WfP) in [cq5a23](../results/latency/cq5a23.md). Neither tier returned a 5xx in that step. In [cq61u7](../results/latency/cq61u7.md), the Paid median at 100 clients was 20.9 s. That figure includes 99 server errors (HTTP 5xx) in 375 uncached requests. These runs do not separate time in the object inbox from time waiting for the PHP lock.

**Experimental read replicas ([#3793](https://github.com/skyphusion-labs/pagefeather/issues/3793)).** The [160-product trial](https://github.com/skyphusion-labs/pagefeather/pull/3797) used 16 read replicas, 96 Store API clients and four writers. Each replica needs a database copy and must check for committed changes with the primary. The primary also handles reads that a replica cannot serve. Read replicas are experimental and unsupported. They are not in 0.8.0.

The code is on `main` and is off by default. The variable `DOSQL_READERS` (1 to 16) turns it on for a site on the built-in database, when `REQUEST_FRAMES` is `on` and `REAL_TRANSACTIONS` is not `off`. If you turn it on, know these limits first:

- **Do not use it for a store that takes real payments.** The cause of the four failed writes below (#3819) is not known.
- **A replica answers only a few requests:** a `GET` with no query string for the home page (only with the page cache off), for posts as JSON (`/wp-json/wp/v2/posts`) and for one product as JSON (`/wp-json/wc/store/v1/products/<id>`). The primary answers everything else, one request at a time.
- **Copies of the data stay after you turn it off** ([#3849](https://github.com/skyphusion-labs/pagefeather/issues/3849)). Each replica keeps its copy of the database in its own Durable Object. The copy can hold customer data and password hashes. No command deletes the copies yet.
- **The check for a visitor who is not anonymous is a list of headers** ([#3850](https://github.com/skyphusion-labs/pagefeather/issues/3850)). A request with a `Cart-Token` header, a `Nonce` header or a plugin's own key header can still go to a replica.
- **The deploy commands cannot set the variable** ([#5207](https://github.com/skyphusion-labs/pagefeather/issues/5207)). You must add it to the Worker's configuration yourself.
- **Replicas can share memory with each other or with the primary** ([#5213](https://github.com/skyphusion-labs/pagefeather/issues/5213)). A gate lets only one of them run PHP at a time in one isolate. A refused request goes back to the primary, or gets HTTP 503 when the primary is busy.
- **The first answer of an idle replica is slow**, because PHP starts again.

The early trials had these failures:

- At `2448cd24`, the second 45 s standalone run on one product returned [one HTTP 502 in 1,978 requests](https://github.com/skyphusion-labs/pagefeather/issues/3815). The client did not record the method or a request ID for that failure. The cause and the outcome of that operation are unknown. The [eight-product runs](https://github.com/skyphusion-labs/pagefeather/issues/3815#issuecomment-7928264654) had one standalone timeout and two WfP timeouts. On WfP, another 22 requests returned HTTP 200 but the client raised `KeyError` during validation.
- The repeat used the same engine with client `53158838`. In the eight-product runs, [four writes returned HTTP 500](https://github.com/skyphusion-labs/pagefeather/issues/3819). Two were standalone savepoint requests. The other two were a commit and an abort on WfP. The records cannot tell us which changes, if any, the database kept. The client could not validate [43 other responses](https://github.com/skyphusion-labs/pagefeather/pull/3797) because the `calls` field was missing (`KeyError:calls`). The 45-second runs on one product accounted for 24 of these failures (2 and 9 on standalone, 13 on WfP). The other 19 came from the 120-second WfP run on eight products.
- At `c87b461b`, [all 19,212 requests across six runs returned HTTP 200](https://github.com/skyphusion-labs/pagefeather/issues/3815#issuecomment-7928855344). Only 19,186 passed validation. The primary served nine reads after a replica declined on standalone and 17 after an overload on WfP. All 26 passed the product checks but lacked the reader metrics. Both affected runs failed the full history check.

The 502 did not recur in the six runs with client `53158838` or the six runs at `c87b461b`. We have no fix for it. It can happen again. The successful requests alone cannot show that every operation ran in a consistent order. Use the [MySQL option](start-here-mysql.md) for a store.

## The sample store is a maintainer fixture (#2173)

The docs measure on a fixed WooCommerce sample store: 2,609 products and 900 orders. Its dump is `tests/fixtures/sample-store.env` and the file it pins. The dump is in a private bucket (`SAMPLE_STORE_BUCKET`, marked private in that file). The comment in `tests/fixtures/sample-store.env` says it holds one real credential-shaped row (the admin email and a password hash), and gives that as the reason the bucket is private. That claim is the maintainers' own; it was not re-measured here.

What this means for you:

- A clone of this repository cannot fetch the dump. `tests/fixtures/load-sample-store.sh` needs that dump as a file (`SAMPLE_STORE`). Only a maintainer with the bucket key can get it.
- Every figure in the docs and in [results](../results.md) that names the sample store was measured on that store. You cannot reproduce those figures with the same data.
- What you can do: make your own catalog, for example with the WooCommerce REST batch endpoint (`POST /wp-json/wc/v3/products/batch`), which is how the sample catalog was made. A store of a different size gives different memory and speed figures.
- Open: a public way to fetch the fixture needs a data review first. No issue is open for that decision yet; [#2173](https://github.com/skyphusion-labs/pagefeather/issues/2173) tracks this text.

## Admin credentials from `worker add` and `wfp site add`

Both commands write a new mode 600 file. The default path is `./<name>.admin.json`. Set `--admin-file <path>` to choose a different path. The command refuses an existing path or symlink. On success, JSON contains the file path in `admin.passwordFile`. Scripts that used the old WfP `admin.password` field must read the new file instead. Log in, change the password, then delete the file. If the WfP install starts and its response is lost, keep the file until you confirm which password applies.

## The npm package (`npx pagefeather`)

The steps are in [onboarding](onboarding.md#the-npm-package-no-clone). These are its limits. Most are stated in the package's own code and tests. Each one has a source.

- **The command spelling in 0.8.0 is `pagefeather site ... --edge cloudflare-wfp` and `pagefeather edge <setup|teardown> --edge cloudflare-wfp`.** Without an edge flag, `site add` creates a standalone Worker. For a SaaS zone, use `npx pagefeather@0.8.0 site add <site> --edge cloudflare-wfp ...`. The older `pagefeather wfp <setup|teardown|site ...>` spelling (#2234) still works. The bare 0.4.x spelling was removed in 0.6.0. `onboard` is the old spelling of `db create` and `db attach`.
- **One site, one Worker, on your account (#2230).** The following standalone examples use the older `worker` spelling. For the current `site` commands see [Workers Free](start-here.md) and [Workers Paid](start-paid.md). `worker add|remove|update|list` makes each site its own Worker (no SaaS zone, no dispatch namespace, no clone). The proof of ownership is a Worker tag, `pagefeather-standalone`, read from the Worker's settings on your account each time. The `site` command caches the record in `.pagefeather/sites/<name>.json` by default. This file cannot prove ownership. On Cloudflare, `remove` and `update` act only on a Worker that carries the tag, and `add` refuses a name that already exists, marked or not. A Worker you made by hand under the same name is never changed.
- **`worker add` never prints the admin password (#2230).** It writes it to a new file, mode 600, as `{"user","password","site"}`. The path is `--admin-file <path>`, default `./<name>.admin.json` in the current folder. An existing file or a symlink is refused, and nothing is made. The file is made before the first request, so a path that cannot be written stops the add before any change. The JSON on stdout holds `admin.passwordFile`, the path, not the password. Log in, change the password, then delete the file. A failure before the install removes the unused file. If the install response is lost, keep the file until you confirm which password applies.
- **`worker remove` of a `--kind wp` site needs `--delete-data`.** The database is inside the Worker's Durable Object, so removing the Worker deletes all content. There is no undo. Without the flag the command refuses and says so. With it, the R2 bucket `pf-sa-<name>-media` is deleted too, but only when the Worker's own binding names it and no other script binds it; otherwise it stays, is listed as LEFT BEHIND with its name, and the exit code is 3.
- **`worker remove` of a `--kind a` site never deletes the database.** It deletes the Worker and its `pf-sa-<name>-oc` cache namespace. The media bucket, the Hyperdrive config and the MySQL database stay, and the command says so. `--delete-data` is refused for `--kind a`. A retained PlanetScale database keeps billing. The removal message gives manual cleanup commands. Verify the account, the bound Hyperdrive ID, the original database and organization, backups and exclusive ownership before deleting anything. A site name alone cannot establish ownership. If the database or config is shared, keep it. Confirm each resource is gone in the same account. An access error cannot establish deletion.
- **`worker add --kind a` needs `--hyperdrive <id>` or `--planetscale`.** With neither, or both, it exits 2 before any request. `--hyperdrive` with an Azure config is the recommended path. PlanetScale is the opt-in, a supported option (one Cloudflare bill, but slower; #2083).
- **`worker add --kind a` makes one transient Worker on a Paid account.** The plan is read by a probe upload, `pf-plancheck-<12 hex>` (20 hex characters for an add with `--retry-file`), deleted and read back gone before anything else is made (no read of Cloudflare tells Free from Paid; #2197). On Free the upload is refused with code 100328 and nothing is made. If the command is cut while the probe upload is in flight, Cloudflare may accept it after the cleanup: look for a Worker with that name prefix and delete it.
- **`worker add --kind wp` and `worker update` fetch the pinned b-dosql bundle.** Use a published version with this change and a b-dosql pin (#2244). The commands verify the modules and packs before creating or updating the Worker. Set `BDOSQL_BUNDLE_DIR` to use a local build. Local builds skip the pin check. Both kinds upload the `/_pf/` remote packs as Worker assets (an assets upload session on the account script), as the dispatch path does. For a local kind `wp` build, the packs are read from `<BDOSQL_BUNDLE_DIR>/../release`, or from `BDOSQL_PACKS_DIR` (pagefeather#394: a site without them holds the bundle zips in the object isolate, and the platform resets that isolate between requests). A bundle built with `OPCACHE_REMOTE=0` carries no packs and uploads none. A local kind `wp` bundle with empty pack zips and no pack index is refused before anything is made.
- **`worker` against the live Cloudflare API: what was measured, and what was not (2026-12-11).** Method: raw `curl` with no package code, on a Free test account only (pagefeather#2252, PR comment 7628074561). Measured: (1) a settings read of a missing Worker is HTTP 404 code 10007; (2) `GET .../scripts/{name}/settings` returns `result.tags` as an array, and an upload with metadata `tags` keeps them; (3) `PATCH .../settings` with only `tags` leaves bindings, compatibility date and flags, placement and usage model unchanged, but it CREATES A NEW VERSION AND A NEW DEPLOYMENT (same code, "Automatic deployment on upload"), so every `worker add` repair and every mark write adds one version to the Worker's history; (4) the plain-script `.../tags` route does exist (HTTP 200, the tags array) although the published API does not list it; `worker` uses the documented settings route; (5) a `DELETE` without force of a Worker whose Durable Object class no other Worker binds succeeds (HTTP 200), so the `--delete-data` check of `remove` (R4) lives only in this command, not at Cloudflare; with another Worker binding the class, a DELETE without force is HTTP 403 code 10064 and with `?force=true` it is 200.
- **The account answers inconsistently for about 2 minutes after a write.** Measured: after an upload of a new Worker, and after a settings PATCH, the script, settings, versions, deployments and list reads and the `?tags=` filter flip between present and absent for about 2 minutes (the filter flapped for about 110 s after a PATCH). One 404 on a Worker made seconds ago is not proof it is absent. So: `worker add` proves absence on two reads at least 120 s apart (it waits if needed and says so on stderr, so an `add` takes at least 2 minutes), and `remove`, `update` and `list` never decide from the tag filter alone. If the settings read and the filter disagree, `remove` and `update` refuse with a message that names a write in the last 2 minutes; wait 3 minutes and run again. `list` reads the settings of every Worker and uses the filter as a hint only (a note on stderr when it differs). A `remove` that runs within 2 minutes of an `add` or `update` of the same Worker may refuse for this reason.
- **`worker remove` never forces a delete.** It sends a plain `DELETE` and, on 403 code 10064 (another Worker binds the Durable Object class), refuses and says so; delete or change the other Worker first. Not measured: a Paid account, `GET /workers/subdomain`, and `add --kind a` end to end.
- **`worker status <name>`** looks up a standalone site by Cloudflare account and Worker name. It reads the active version and database binding. The JSON health field records the HTTP result for the public homepage. It reports missing, unowned and unreadable Workers separately in JSON. The JSON `backup` field comes from the same record that `worker doctor <name> --backup` reads, in the site's `MEDIA` bucket: `verified` (with `verifiedAt`, sizes and the manifest hash), `unrecorded` (no record in the bucket; run `worker backup`), or `unreadable` (with a `reason`; the record is damaged, does not match the site, or R2 could not be read). A failed backup read never changes the exit code, which follows the homepage health. "Verified" means the backup passed its own size, hash and row-count checks when it was made. It detects corruption. It does not prove that nobody changed the record, because it lives in the same bucket the Worker can write (#2899, #2901, #2967). It needs no local deploy files.
- **`worker doctor [<name>] [--kind wp|a]` is read-only.** It checks the account's `workers.dev` subdomain and loads the requested bundle. A site name adds the active Worker version, binding names and types, and the homepage HTTP status. The command reports a local bundle as unverified. It does not test write permissions or probe the Workers plan.
- **`worker backup` and `worker restore`** cover standalone WordPress database rows and the media objects under `uploads/` (#2901). For a SQLite site, a visitor or cron write does not fail the backup; stop media uploads and deletes first. A site built by an older release needs `pagefeather site update <name>` first. For a MySQL site, stop all application and background writes during backup. Store the private backup directory at a path you choose. `worker doctor <name> --backup` reads the latest verified record in the site's R2 bucket. Restore creates a new Worker and requires a fresh database. A SQLite restore can stop with HTTP 404 on the first database import ([#3807](https://github.com/skyphusion-labs/pagefeather/issues/3807), cause unknown). The CLI tries to disable the new site and prints a cleanup command. Verify that the name identifies the partial target, then run `pagefeather worker remove <name> --delete-data --confirm <name>`. Check that cleanup succeeded before restoring the same backup to a new name. [Standalone recovery](operator.md#recover-a-standalone-worker)
- **`worker rollback <name> --version <id> --keep-data`** deploys a prior version of the same Worker. It checks that the version keeps the same resource bindings. Rollback cannot reverse database schema changes or Durable Object migrations. Database and media recovery use `worker restore`.
- **`worker preview <add|update|remove>`** takes the operation's arguments and shows the account, site, database, and storage changes. For example, run `pagefeather worker preview remove blog --delete-data --confirm blog --json` to see what removal would delete or retain; with `--json` the output is the one envelope every command prints, and the preview report is its `result.report`. Preview works with standalone SQLite or an existing MySQL Hyperdrive config (#2898). It reads the provider and verifies the bundle without writes. It cannot confirm the Workers Paid upload probe, write permissions, or the MySQL connection. Run the actual operation to recheck the target and apply changes.
- **The WordPress static files go up as Workers static assets (#4489).** `site add` and `site update` (and the `worker` spelling) read `wordpress-static.tar.gz` of the release and upload the WordPress CSS, JavaScript, image and font files with the Worker, then read three of them back. Under `wp-content`, only files in `plugins`, `themes` and `mu-plugins` are uploaded. An uploaded file changes only with `site update`: it is served before the Worker runs, and the site code is locked, so wp-admin does not change it. This covers the default Cloudflare edge with SQLite and MySQL, and Workers for Platforms with MySQL. It does not cover these:
  - SQLite on Workers for Platforms. It waits for [#4473](https://github.com/skyphusion-labs/pagefeather/issues/4473).
  - A site that the provisioning Worker or the one-click manager makes ([#4495](https://github.com/skyphusion-labs/pagefeather/issues/4495)).
  - The computer or service that runs the command must hold the whole file set in memory, and more while it uploads. Peak memory of `site add` and `site update` was up to about 1.2 GB for a MySQL site and up to about 800 MB for a SQLite site (maximum resident size of the command in live runs on macOS; the highest measured values were 1,130,545,152 bytes, a [`site update` with empty caches](../results/runs/3844-wfp-published-update.md), and 778,747,904 bytes). Give the command at least that much free memory ([#4494](https://github.com/skyphusion-labs/pagefeather/issues/4494)).
  - An update does not keep the hashed file names of the previous build ([#4490](https://github.com/skyphusion-labs/pagefeather/issues/4490)).
- **Workers for Platforms without a clone supports approach A only.** `site add --kind wp` (the b-dosql kind) needs a bundle folder that you build from a clone (`BDOSQL_BUNDLE_DIR`). The WfP command fetches only the approach A bundle, and it uploads no packs for kind `wp` (#4473). `deploy/wfp/site` is the path that carries the packs of a b-dosql site. With the WfP command, a remote-packs build is refused: build with `OPCACHE_REMOTE=0`, where the zips stay in the Worker and [#394](https://github.com/skyphusion-labs/pagefeather/issues/394) records isolate resets. `site update` cannot update a kind `wp` site that already reads remote packs, with any bundle, until #4473. The site keeps its current build. Standalone `site add` on the default Cloudflare edge can fetch the b-dosql bundle.
- **The WfP commands require a SaaS zone.** With no `WFP_SAAS_ZONE_ID`, the command refuses and names `deploy/wfp/site` (#294). The reference path with Terraform workspaces is a clone path.
- **`onboard azure` uses the MySQL client.** Provide the exact Azure server host, its region and the admin login. The npm path reads back the site user's grants, TLS requirement and connection cap before creating Hyperdrive. Install the Oracle MySQL client and put it on your path or set `PF_MYSQL_BIN`. `onboard vultr` still needs a clone. No provider is chosen by default.
- **It needs Node 22 or later,** `pscale` for the PlanetScale step, and network access to github.com (the bundle download) and to the PlanetScale API (the remove).
- **The bundle is pinned.** The package carries the digest of the release's `a.SHA256SUMS` (approach A) and of its `SHA256SUMS` (the b-dosql bundle), and the release attestation backs each digest. A package published before the b-dosql bundle was attested (the first release cut after #2244 merged is the first) has no b-dosql digest, and it refuses to fetch that bundle. A release whose assets were swapped or deleted after the build stops every install of that version (fail closed). The fix is a new version. The attestation proves the build, not that the code is safe.
- **The setup pieces are not in Terraform state.** `setup` makes the shared pieces of the SaaS zone through the Cloudflare API. Never mix it with `deploy/wfp/up.sh` on one account. `setup` refuses a deployment that `up.sh` made, and teardown will not delete it. The other way is not guarded: `up.sh` may adopt or fight pieces that `setup` made.
- **The zone must be one made for this.** The `*/*` route sends every proxied host of the zone to the dispatcher. So `setup` refuses a zone that has any Worker route, any proxied DNS record or any custom hostname. No flag accepts them.
- **The WAF is the floor only.** `setup` makes three custom rules and one rate limit rule, on every plan: it blocks requests for `wp-config.php`, `/wp-content/debug.log`, `/.env`, `/.git/` and PHP files under `/wp-content/uploads/`; it challenges author enumeration (`/?author=N`); it blocks `xmlrpc.php` outright (so a site with `XMLRPC=on` loses it); and it blocks `wp-login.php` above 5 requests per IP in 10 s, for 10 s (counted per IP and per colo). It has no Cloudflare Managed Ruleset and no `xmlrpc.php` flood limit on Pro and up. `up.sh` installs those two. The outbound Worker passes every request on (no allowlist).
- **Teardown deletes only what carries setup's mark.** The namespace and the site map cannot carry a mark. Teardown deletes them only when a marked `wp-dispatch` binds them and both are empty. Otherwise it leaves them, says "NOT complete" and exits 3. A rule of yours in a ruleset that `setup` made stays, and that ruleset keeps the mark in its description. `setup` then refuses the zone until you clear the description or delete the ruleset by hand.
- **Read-back lag.** Cloudflare lists lag after a delete. In np1209 run 1 on 0.4.1, teardown stopped on that lag, at the fallback origin and then at the two rule sets. The upper bounds were about 80 s (fallback origin) and about 25 s (each set of rules). They are upper bounds, because nothing was read in between. From 0.4.2, teardown polls each read-back for 180 s by default (`PF_TEARDOWN_READBACK_S`, 10 to 900; #2066). Setup polls its create read-backs the same way, and the variable is now `PF_READBACK_S` (the old name still works; pagefeather#2093). Past the budget it says the piece "does not read back gone". Run it again: it works on a partial set.
- **`site remove --delete-data --confirm <name>` needs `WFP_KV_ID` and `WFP_NAMESPACE`.** `site add` finds them. `site remove` does not. Use the id that `setup` prints.
- **The PlanetScale delete is not measured on a live account.** The delete of the database and of the Hyperdrive config (#2054) is tested against stand-in APIs. The np1209 exit run measures it; its result is in the [run record](../runbooks/npx-exit-proof.md#run-record). A whole clean run of every step on 0.4.2 is not recorded yet.
- **The token file** (`--token-file`) is removed only when the Worker upload was never started. After the upload starts, it is kept, and the message names it (#1802, fixed in #2021).
- **A test gap that stays open (#1733, T1).** No test fails when a caller of `provider-caps-cli.mjs` reads exit 0 alone. The callers are bash scripts, and the package does not ship them. So this limit does not reach the npm path. It stays open for the clone path.

## Standalone Worker media bucket checks (#2254)

Removal lists the account's Workers and follows any additional pages. It also checks dispatch Workers and Pages project settings before deleting a media bucket or cache namespace. Give the token Pages Metadata Read or Pages Read for the inventory. If a Pages deployment may still use an older binding, the command keeps the resource and reports it. The Worker and its SQLite database can still be removed with `--delete-data`.

If a list, a script or project in a list, the deployment history of a Pages project, or the title of the KV namespace cannot be read, the release decides what happens:

- **0.7.2** removes the Worker, keeps the resource and exits 3. A second run cannot finish: it finds no Worker.
- **0.8.0 and later** exit 2 and delete nothing, the Worker included, when that failed read is the one thing that stops the proof for a resource. Correct the cause (for example, give the permission) and run the same command again. If the read fails each time, the message gives the steps to remove the site by hand, without the proof. When another reason already keeps every resource (another script binds it, the name is not the one Pagefeather made, or a Pages deployment history is not proven static), the command deletes the Worker, keeps the resources and exits 3, also with a failed read.

Cloudflare refuses to delete an R2 bucket that holds objects. Empty it first: see [Delete buckets](https://developers.cloudflare.com/r2/buckets/delete-buckets/) (read 2026-12-25).

Use `worker add ... --retry-file ./site.retry.json` to retry a failed add before the Worker upload starts. Run the same command with the same file. The file records a random suffix for this run's R2 bucket and KV namespace. Keep it private. It contains no passwords or tokens. A successful add removes the file. A rerun must name the same token file and admin file paths as the first run. After a successful add no file shows that run; see [Files of an add that stopped](operator.md#files-of-an-add-that-stopped). If the upload starts, inspect the Worker before deciding how to recover. An interrupted process can leave a lock file. Remove the lock only after you confirm the process recorded in it has stopped. An empty lock names no process: see [Files of an add that stopped](operator.md#files-of-an-add-that-stopped). This option covers plain WordPress and sites using an existing Hyperdrive config. It does not retry PlanetScale database creation.

## Requests to the site's own URL (#1157)

A Worker cannot fetch its own site. Cloudflare refuses a same-zone `fetch()` without a service binding (error 1042, `workers.dev` included). The PHP runtime that asks is also busy with the request that asks. So a `wp_remote_get()` of the site's own URL (a "self-fetch") is answered in one of these ways, in this order:

1. **The overflow pool is on** (approach A, `PHP_OVERFLOW` on): the request runs on one named pool object (`ovf-self`), one hop deep (#1170). That road gets the public road's checks on every hop, redirects included: a path under `/_` is answered 403, `xmlrpc.php` is answered 403 while `XMLRPC` is off, and `x-pf-*`, `x-wp-public-origin`, `x-perf-sent` and `x-spike-token` request headers are dropped.
2. **The pool is off, and the page is in the front page cache:** a guest GET is answered from the cache (#1326).
3. **Otherwise:** the request is refused. PHP gets a `WP_Error` ("a request to this site itself is refused ..."). A refused self-fetch logs one `self-fetch` line with `outcome: "refused"`.

**One workaround for case 3: url-details** (`GET /wp-block-editor/v1/url-details`, the block editor's link preview). When the refused request is a GET that core's url-details controller sent (it is tagged through `rest_url_details_http_request_args`), `php/url-details-self.php` answers it in-process, with no HTTP hop. The answer is a 200 whose body is a minimal `<head>` built from WordPress's own data. Core's controller then parses it, caches it (its 1 h site transient) and applies `rest_prepare_url_details`, as it does for a fetched page. The response carries `x-pf-synthetic: url-details-self`. This is the site's own host only, GET only, and url-details only.

**How it differs from stock WordPress:**
- **`title`:** core's document title for the post that the URL names (`url_to_postid`), or for the front page. It uses the same parts and the `document_title_separator`, `document_title_parts` and `document_title` filters, but without the main query. A plugin that changes the title by reading the main query (`pre_get_document_title`, or a `document_title_parts` callback that checks `is_singular()`, as SEO plugins do) gets a different result. A paged URL (`/page/2`) has no "Page 2" part.
- **`icon`:** what `wp_site_icon()` prints (core reads the first `rel=icon`). It is empty when the site has no site icon, as on stock.
- **`description` and `image`:** always empty. Core prints no `meta description` and no `og:image`, so stock is empty too. A plugin or theme that adds them (SEO plugins do) is not reflected, because the page is not rendered.
- **Still refused (404 `no_response`), never guessed:**
  - a URL that names no post or page (an archive, a term, an author, search, a custom route);
  - a post that an anonymous visitor cannot see (draft, private, trash). Stock's anonymous fetch gets a 404 for these too.
  - a classic theme without `title-tag` support, which prints its own `<title>`. A block theme is answered: its template prints core's document title whether or not it declares `title-tag`.

**Other self-fetches on an uncached URL with the pool off stay refused:**
- Site Health's loopback and REST availability tests;
- the theme and plugin file editor's loopback check after an edit;
- HTTPS detection (`wp_update_https_detection_errors` fetches the home URL);
- Action Scheduler's async queue runner (a POST to `admin-ajax.php`; due actions then wait for the cron alarm);
- `spawn_cron()`. #1310's cron self-tick covers cron in another way.
- any plugin that calls its own REST route or front end;
- oEmbed discovery of an own URL that is not a post or page.

oEmbed of the site's own posts and pages is NOT a self-fetch: core resolves it in-process (`wp_filter_pre_oembed_result` on `pre_oembed_result`, through `url_to_postid`). No HTTP request is made, so it is not refused.

**Measured so far:** the decision path only, in `tests/url-details-self-test.php` (23 checks) and `tests/self-fetch.test.mjs`. 16 mutants of the guards each turn one of them red. The live proof on `cf759hw` (pool off) and the two gb navigation specs ("can update page link to a new page link" and "Focus management when using the navigation link appender") are on #1157.

## Outbound HTTP from PHP: redirects and private addresses (#3179, PR #3187)

PHP's outbound HTTP follows redirects in the Worker. PR #3187 changed three things, and each has a limit.

- **A cross-origin redirect drops most headers.** A hop to another scheme, host or port keeps only `accept`, `accept-language`, `user-agent` and, while the body goes, `content-type`. Cookies, `authorization` and every other header are dropped, and they do not come back on a later hop. WordPress's own HTTP library (Requests) re-sends all request headers on a redirect, so a plugin that relies on a custom header surviving a cross-origin redirect will see it missing. This is the intended change.
- **A DNS check for a public address cannot pin the address that is used.** When a caller sets `reject_unsafe_urls`, each hop's host must resolve to a public address. The Worker then calls `fetch()`, which looks the host up again and picks its own address. Between the two lookups the answer can change. The check refuses most private targets. It does not prove which address `fetch()` connects to, and Workers gives no way to pin it.
- **Cloudflare's own outbound protection is the second layer.** This is from the Cloudflare documentation, not a measurement on our Worker: [Outbound fetch() IP protections](https://developers.cloudflare.com/workers/runtime-apis/fetch/). A deployed Worker's `fetch()` returns 403 (error 1003) for a private, loopback or link-local IP literal. It returns 530 (error 1016) for a host that resolves to 0.0.0.0/8, 10/8, 127/8, 169.254/16, 172.16/12, 192.168/16, 255.255.255.255/32, ::1, fc00::/7 or fe80::/10. It returns 409 (error 1024) for a host that resolves to a Cloudflare-owned IP. We did not test this on a Cloudflare account, and the documented ranges are the only ones we rely on it for.

## A new tag added just before Publish can be lost when the site answers slowly (#1403)

**What you see:** in the block editor, you type a NEW tag (one that does not exist yet), press Enter, and click Publish at once. The tag shows in the Tags box, but after a reload the post has no tag. The tag itself was created. Only the post did not get it.

**Why:** the editor does not wait for a new tag to be created before it saves the post. This is upstream Gutenberg behaviour, not something our site adds. At the pinned Gutenberg (`89408c2b`, the one WordPress 7.1.5 ships):

- The Tags box shows the new tag at once ("Optimistically update term values", [flat-term-selector.js](https://github.com/WordPress/gutenberg/blob/89408c2b9bd944575dfa9039bc6870da1c8f56cb/packages/editor/src/components/post-taxonomies/flat-term-selector.js#L205-L237)). It adds the tag's id to the post only when the create call answers (`Promise.all(... findOrCreateTerm ...).then(... onUpdateTerms ...)`).
- Nothing there locks saving while that call runs (no `lockPostSaving`).
- `savePost` saves the edits it has at that moment ([actions.js](https://github.com/WordPress/gutenberg/blob/89408c2b9bd944575dfa9039bc6870da1c8f56cb/packages/editor/src/store/actions.js#L187-L230)).

So whichever answers first wins. On stock WordPress on a local server, the tag create answers in milliseconds, so the tag is in place before Publish. On our sites a REST call takes about half a second (#1078). In #1201's runs, the publish began 160 ms before the tag create answered, and the post was saved without the tag.

**Measured:** the upstream test `taxonomies.spec.js` "should be able to open the tags panel and create a new tag" failed 4 of 4 on the WfP built-in database site `cf759a`. It passed on stock, and it passed on `cf759hw` ([evidence](https://github.com/skyphusion-labs/pagefeather/issues/1403)).

**What to do:** after you add a new tag, wait until the editor has finished saving it (about a second) before you click Publish. Or check the Tags box after the first save, and save again if the tag is missing. Tags that already exist are not affected: their ids are known at once.

## A plugin that writes its own files can report success when R2 did not save them (#4919)

The engine runs PHP 8.3. On that version `copy()`, `file_put_contents()` and `move_uploaded_file()` return true when the write to R2 fails, and `fclose()` returns true on every version.

WordPress media uploads, sideloads, `wp_upload_bits()` and large uploads report the failure as an upload error. A generated image size that R2 did not save is not listed, with the GD editor and with the Cloudflare Images editor. These cases are not covered:

- A plugin that writes files under uploads itself, without these WordPress functions, gets success.
- A plugin that replaces the image editor with its own: a `-scaled` or `-rotated` main image that R2 did not save can stay the attached file.

With the GD, Cloudflare Images and Bunny editors, a `-scaled` or `-rotated` main image that R2 did not save is not used: the attachment keeps the original photo. An image edit (crop, rotate, scale) that R2 did not save shows an error, and the attachment keeps the old file. When only a size fails during an edit, that size is not listed (Cloudflare Images) or keeps its earlier file (GD, Bunny).

When R2 does not answer, the upload can be reported as an error although the file is in R2. Pagefeather does not delete it. When the copy of a large upload gets no answer, or an error, a small text file that points to the staged upload can stay at the public address of the file.

## Two upstream block-bindings image tests race the image load (#1400)

**What this is:** two Gutenberg end-to-end tests are excluded from our runs. They test the test, not the site: no editor behaviour you can see is wrong. They are "Registered sources > getValues > should show the returned values in image attributes" and "... setValues > should be possible to edit the value of the text custom field from the image alt", in `custom-sources.spec.js`. The block binding itself works on our sites: the bound values reach the image every time.

**Why they fail:** each test inserts an Image block whose image is a fresh upload, then clicks the `<img>` with `force: true` ([L231](https://github.com/WordPress/gutenberg/blob/89408c2b9bd944575dfa9039bc6870da1c8f56cb/test/e2e/specs/editor/various/block-bindings/custom-sources.spec.js#L223-L231), [L1011](https://github.com/WordPress/gutenberg/blob/89408c2b9bd944575dfa9039bc6870da1c8f56cb/test/e2e/specs/editor/various/block-bindings/custom-sources.spec.js#L1003-L1011)). `force` skips Playwright's wait for the element to be visible. Until the image arrives, the `<img>` has `height: auto` and no height, so the click fails at once: "Element is outside of the viewport". On stock WordPress on a local server, the image arrives in a few milliseconds, before the click. On our sites it takes 142 to 219 ms (#1400), and the click starts about 40 ms after the image is requested.

**Measured:**
- On `cf759hw` (approach A) and `cf759a` (WfP built-in database), both tests failed 8 of 8, always with that error. The traces show each click starting while its image GET was in flight ([evidence](https://github.com/skyphusion-labs/pagefeather/issues/1400#issuecomment-7110538766)).
- **The control on stock:** stock WordPress 7.1.5 in wp-env, with a proxy that delays only `/wp-content/uploads/*`. Both tests passed 6 of 6 at 0 ms, 4 of 6 at 150 ms, and **0 of 6 at 250 ms and at 400 ms**, every failure the same error ([the rule](https://github.com/skyphusion-labs/pagefeather/issues/1400#issuecomment-7111624141), [the reading](https://github.com/skyphusion-labs/pagefeather/issues/1400#issuecomment-7112225805)).

So any host whose uploads take about 150 ms or more fails these two tests, stock WordPress included.

**The engine lever:** #1418. On approach A, every uploads GET crosses to the placed entrypoint and is not stored at the edge. Shortening that would make every image faster for real visitors and editors. It would not reliably get a first image under 40 ms, so the exclusion stays.

## Permalinks: a structure saved with /index.php stays until you re-save it (#1345)

Before #1345, WordPress on this engine believed that URL rewriting was not available. So Settings, Permalinks offered every structure with an `/index.php` prefix: choosing "Post name" saved `/index.php/%postname%/`, not `/%postname%/`. The engine has always sent every path that is not a file to `index.php`, so pretty permalinks without `/index.php` do work. Since #1345, the screen offers them, as on a stock Apache or nginx host.

**What to do on a site set up before #1345:**
- **If your permalink structure starts with `/index.php/`** and you want stock URLs, go to Settings, Permalinks, choose your structure, and save. That is the only change needed. WordPress keeps a stored structure until an admin re-saves this screen, so the engine update alone does not change it.
- **Old links keep working:** WordPress redirects an `/index.php/...` URL to the new permalink.

**Why it matters:** under `/index.php/%postname%/`, a post whose slug is all digits (an untitled post gets its id as the slug) can answer 404. Its URL is read as a year archive, because WordPress only renames such slugs when `%postname%` comes first in the structure. Under `/%postname%/` the slug becomes `<id>-2`, and the post is served.

## The built-in database option

### When the site storage is full

The built-in database is in one Durable Object. Cloudflare sets a storage limit for each object. On Workers Free it sets a second limit for the whole account.

We measured both on 2026-12-30, on a Workers Free account, with small test Workers and not with a WordPress site ([method and results](https://github.com/skyphusion-labs/pagefeather/pull/4929#issuecomment-8205667393)):

- One object held 10 GiB (2,621,440 pages of 4,096 bytes).
- The account limit took effect some minutes after the account went over it.
- No SQL statement failed. The statement ran, and then Cloudflare refused the commit and restarted the object. So WordPress cannot catch this fault.

What you see:

- Reads continue. A write that does not make the database larger also continues.
- A request that makes the database larger fails. The writes that it did not commit yet are lost. The writes that it committed before can stay.
- A POST, or another request that is meant to save (also a GET with a method override), gets HTTP 500 with `x-platform-error: storage-full`. `x-write-loss` is `rolled-back` when the site can prove that nothing was saved, and `unknown` when it cannot. Check the result before you try again.
- A page view (GET, also HEAD and OPTIONS) gets HTTP 503 with `x-platform-error: storage-full` and no `Retry-After` when the site can prove that nothing was kept. The text says that the storage of the site is full. When the site cannot prove this, the page view gets the HTTP 500 above. On a closed site it cannot, so page views get the 500 there too. With `REQUEST_FRAMES=off` (not the default), the site does not try to prove it, and a page view always gets the 503.
- The Worker log has a line with `"m":"storage-full"`.

We tested these answers and the log line on 2026-12-30 at the real 10 GiB limit ([method and results](https://github.com/skyphusion-labs/pagefeather/pull/5022#issuecomment-8206548986)). The test used the real front code and undo log, and a small stand-in for WordPress, not a whole site. Over the account limit of Workers Free, these answers are tested locally only.

**The site can stay closed.** This can occur when a request that mainly deleted rows dies on a full site. Before each request, the site first undoes the request that died. The undo can leave the database a little larger than the dead request did. In our test, where the request deleted 150 rows, it was up to 5 pages (20 KB) larger. If there is less free space than that, Cloudflare refuses the commit and restarts the object, and the next request does the same. Each uncached request then fails, and the site stays closed. This does not always occur: in two test runs the undo added no page. It can also occur when other writes use the space that the dead request freed. Most answers are then HTTP 500 with `x-write-loss: unknown`, because the site cannot read what the request saved.

**The way out.**

- **The account limit of Workers Free:** move the account to Workers Paid. Cloudflare documents no account limit there ([limits](https://developers.cloudflare.com/durable-objects/platform/limits/)). We have not tested this move on a closed site.
- **The 10 GiB limit of one object:** you cannot raise it. If the site is closed at this limit, an owner has no way to repair it today ([#5021](https://github.com/skyphusion-labs/pagefeather/issues/5021)). Every command runs the undo first, so no command can delete rows before it. `pagefeather site backup` takes a database export of up to 256 MiB, so it cannot hold a copy of a database of this size. Keep the site well below 10 GiB.

If the site is at a limit but not closed: in the test Worker, deletes of 5 and of 60 rows worked at the 10 GiB limit. We have not tested a delete in wp-admin on a real site.

### Deactivating WooCommerce can return 500 on a site that has been running (#219)

Deactivating WooCommerce in wp-admin, on a `b-dosql` isolate that WooCommerce already warmed, can return 500. The cause is the 128 MB isolate cap, and here it is not the WebAssembly heap: on that isolate the heap was at 99 MiB, and the overflow is the JavaScript heap, which `x-wasm-mib` does not show (#219, 2026-11-09). #219 is closed as not planned; this section is its record. A skip of WooCommerce, as the media-upload path uses, cannot apply, because the request is about WooCommerce itself. The lever is memory headroom, mainly lazy MEMFS nodes (`LAZY_NODES=on`, #218). The store Container (approach C) was retired (#214), so it is not the fix here. That is separate from the open question of where wp-admin runs (Workers or a Container), which is decided after the new engine is fully tested.

### Scheduled actions run at about one a minute (#4306)

On b-dosql one cron run takes one Action Scheduler action and one WP-Cron event. By default runs are about 60 s apart (`CRON_INTERVAL_MS`), so N due actions need about N minutes. A request that queues a WooCommerce email pulls one run forward (#969). A run is skipped while PHP is busy, so the drain can be slower. After about one interval of this, the run takes its turn in the PHP queue, behind the requests that are already there. It waits as long as a queued request can (60 s by default, 2 minutes at most). If it gets no turn, a later run tries again. Page cache purges still go out during this wait. A retry of a rejected email, and an email that becomes due, wait with the run. One wait is 60 s by default and 2 minutes at most, and a run that gets no turn adds this time to the next run. This limits when a run starts, not how long one action takes. The effect on checkout time under load is not measured (#5250). This rate is read from the code; do not raise `CRON_AS_ACTIONS`, because at 4, 12 of 13 runs reset the isolate (#357). Measured on 2026-12-24, one run on a small new store: after 50 orders, the due background work was done about 111 minutes after the last checkout ([#4306](https://github.com/skyphusion-labs/pagefeather/issues/4306), [run record](../results/runs/3828-woo-trials.md)).

### A slow database export holds PHP (#3912)

A direct `/_dbexport` download holds the site's PHP until the reader takes the last line, so other requests wait and can answer 503. Use a fast connection and set a time limit on the client (`curl -m`, for example).

### No `CONVERT_TZ` (#1635)

The built-in database has no MySQL `CONVERT_TZ` function, so a query that uses it fails, and the admin page can still answer 200 with that data missing. It was seen once, on a WooCommerce orders query; which screen sends it is not known.

### A database trigger can stop the restore of the plugin list (pagefeather#5043)

Pagefeather holds the old `active_plugins` value until a request is kept. It puts it back when the request is rolled back.

- **The database refuses the write after a commit point** (a send, for example), by a trigger with `RAISE(ABORT)` or a column that was renamed: that list keeps the newer value, and the site runs on. The log has a line with `"m":"plugin-hold-refused"`. The request is not reported as rolled back.
- **The database refuses the write while the frame is still open** (no commit point since): the replay of the undo log fails on the same refusal, and every request answers HTTP 500 until the cause is gone.
- **A trigger with `RAISE(IGNORE)`, or an AFTER trigger that writes the value again,** is not noticed. The list is then not the old one, and nothing says so.
- **An SQL error that Pagefeather does not know** (measured: malformed JSON, integer overflow, a wrong number of values) also keeps the site closed.
- **A trigger with `RAISE(ROLLBACK)`** ends the whole restore. The held values stay, and every request answers HTTP 500 until the trigger is gone. Pagefeather has no command that removes the trigger while the site is closed: each operator command runs the same recovery first. Do not add such a trigger to the options table. (Measured in local workerd. The SQL tools of the Cloudflare dashboard were not tested.)

### In one `ALTER TABLE`, write a new column before a key that uses it (#5302)

On the built-in database, D1 and Bunny Database, an index key that uses a column that the same `ALTER TABLE` adds must come after that column, else the statement answers 1072. MySQL accepts both orders.

With Deno, which runs each statement alone, a refused `ALTER TABLE` with more than one key can leave an earlier key in the record (#5264). `ALTER TABLE t DROP KEY name` removes it (`DROP PRIMARY KEY` for a primary key).

## Turnstile does not check the UCP checkout route (#5061)

Turnstile, when it is on, checks two WooCommerce checkouts: the classic checkout form and the Store API checkout. WooCommerce 11.4.2 also has UCP (Universal Commerce Protocol), a checkout for AI agents, under `wc/ucp/v1`. Turnstile does not check that route.

A new store starts with UCP off. A store that updates keeps the setting it has, and with no setting UCP is off.

An owner can turn it on with the switch "Allow AI assistants to shop your store", under WooCommerce > Settings > AI tools > AI shopping. The switch is not on the Features screen. The option is `woocommerce_feature_ucp_enabled`, and the value `yes` is on.

This switch opens the public `wc/ucp/v1` routes, and Turnstile does not check them. A robot can make pending orders that hold stock. The buyer still pays in the browser. If you turn it on, put your own protection in front of those routes, for example a rate limit. This comes from the WooCommerce 11.4.2 source; we did not load the settings page in a browser.

## The guest page cache

### A page that depends on a request header must say so

The guest page cache stores a page under its path and query string. It does not store a page for a request that has a
WordPress cookie (a logged-in user, a cart, a comment author), an `Authorization` header (Basic auth, application
passwords), or a path in the no-cache list (`/wp-admin`, `/wp-login.php`, `/wp-json`, `/cart`, `/checkout`,
`/my-account` and the others in `PAGE_CACHE_NO_PATH` in `runtime/page-copy.mjs`).

For every other guest GET, the cache follows the response's own headers:

- `Cache-Control: private`, `no-store` or `no-cache`: the page is not stored.
- `Vary`: a page that sends `Vary: X-Something` is not served to a later request that has no `X-Something` header
  (measured). A request with a different `X-Something` value was not measured, so do not rely on `Vary` alone for a
  page that is different for each caller.
- No `Vary` and none of those `Cache-Control` values: the page is stored by URL, and every later guest at that URL gets
  the same copy for the cache time (`PAGE_CACHE_TTL`, 120 s by default).

So a theme or plugin that builds a different guest page from a request header (a custom header, a device or region
header, an API key in a header) must send `Vary` naming that header, or `Cache-Control: no-cache` (WordPress's
`nocache_headers()`) or `private`. For a page that is different for each caller, send `private` or `no-cache`
rather than rely on `Vary`. Without one of them, the first answer at that URL is the one that guests get. This is how any
cache that keys by URL behaves; a site behind a CDN has the same rule.

### On overload, a logged-in or cart visitor gets "site is busy" (HTTP 429), not a stale page (#1328)

When the site is too busy to run a request (the PHP lock sheds it), Cloudflare serves the stored guest copy of that URL, marked STALE, in place of the engine's 503. It does this even for a request that never went to the cached entrypoint, for example one with a WordPress login or cart cookie. Measured on cf759hl, 2026-11-22, 3 of 3. That would show a guest's page to a shopper.

So the engine answers that busy refusal with a **429** instead, with the same "site is busy" text and `Retry-After`, because a 429 reaches the client as is (3 of 3). This applies only to a page GET or HEAD whose URL can have a stored copy but which carries a WordPress cookie, authorization or an operator header (`page-copy.mjs`). Guests keep the stale copy on a shed. REST, ajax, the Store API, admin, cart, checkout and my-account keep their 503.

What this does not cover:
- **Other errors:** only the busy answers (`x-overloaded`) are changed. A PHP error (500), a write-loss answer, or a Worker that throws or runs out of memory on such a request may still be answered by the stale guest copy. On approach A the edge did this for a busy 503 (#1328). A test on `b-dosql` (Workers Free, 2026-12-22) did not see it on a cart request: for a forced 500 up to 650 s after the copy was stored, or for a thrown error up to 60 s. That test had no positive control: guests got the stale copy, but no forced cart request did. It is one site and one location, and it is not proof that it cannot happen. Approach A with these errors, and a reset of the Worker, are not measured (#1373).
- **Not measured yet:** whether a cookie request's 429 replaces the stored guest copy, so that the next guest gets a MISS.

## Memory limits: the three figures

Three memory figures appear in these docs. They are not the same limit.

| Figure | What it is |
|---|---|
| 128 MB per isolate | Cloudflare's documented limit. The Workers limits page, as read in [evidence](../research/design-394-bundle-out-of-memory.md), 2026-11-13. That page includes the JavaScript heap. |
| about 255 MiB | Measured reachable size in an empty isolate (#394, [evidence](../research/admin-memory-matrix.md), 2026-11-14). |
| 117 to 119 MiB of wasm | The measured write ceiling (#598). This is the figure that binds a site. |

`x-wasm-mib` is the PHP WebAssembly heap only, so the JavaScript heap is not in that header.

## A heavy plugin set: memory and bundle size (the built-in database option, measured 2026-11-11)

Measured on a real store imported for skyphusion-labs/ggc#101. It runs WooCommerce 11.2.1, Rank Math 1.0.280, skyphusion-ai 0.6.2, MCP Adapter 0.7.1 and twentytwentyfive, on a site in `deploy/wfp`. The test was a guest probe: the home page, the Store API, the shop, a product, the cart and a cheque checkout.

| plugin set | PHP memory per request | result | bundle (the four files the size gate counts) |
|---|---|---|---|
| with Rank Math | 119 MiB, the runtime recycled on every request | every other request 503; no checkout completed | 61.46 MiB |
| without Rank Math | 99 MiB (the shop page alone reaches 119 MiB and recycles, still 200) | 24 of 24 checks pass over 3 runs; checkout works | 58.40 MiB |

So memory, not the code, decides whether a store this heavy runs on b-dosql. With Rank Math the requests reach 119 MiB of wasm: the top of the measured write ceiling (117 to 119 MiB, the figure that binds; see the three figures above). The isolate cap itself is 128 MB. The bundle has a limit too: the Worker limit is 64 MiB uncompressed. `deploy/wfp/lib.sh bundle_size_check` stops an upload above `BUNDLE_MAX_MIB` (default 62), and `build_dosql`, `site.sh up` and `site update` all run it. If your store needs Rank Math, or a plugin set this heavy, approach A (MySQL through Hyperdrive) is the better fit, rather than b-dosql.

## The top 60 plugins (sprint pc1202)

Sprint pc1202 measured the 60 most popular plugins, one at a time: 36 works, 17 limited, 7 not yet. The full table, the cut rule and the plugins that Cloudflare makes unneeded are in [plugins.md](../engineering/plugins.md#the-top-60-plugins-sprint-pc1202-2026-12-05). Source: #1649, comment PC-FINAL-CUT.

What that table does not tell you:
- **Tier a (MySQL) for plugins 21 to 60 is measured on PlanetScale only.** Plugins 1 to 20 also have an earlier Azure MySQL verdict, from an older server, which the cut does not count.
- **Edge caching is not measured on tier a.** Whether a plugin breaks the edge cache was not measured there (#1857).
- **Features are mostly not measured.** A row says the plugin activates, runs and deactivates without breaking the site, not that its features work.
- **One run per plugin per tier,** with no repeat, and **one plugin at a time** (see [How many plugins fit](#how-many-plugins-fit)).
- **Not yet (a break on at least one tier):** elementor, wordpress-seo, wordfence, all-in-one-seo-pack, complianz-gdpr, duplicator, google-listings-and-ads. Tracked in #1714, #1715, #1719 and #1790.

**Mail plugins.** A site can opt into [SMTP through PHPMailer](../../deploy/README.md#smtp-with-a-wordpress-mail-plugin) on port 465 or 587. Plugins that open their own PHP sockets cannot use the bridge.
Workers for Platforms uses an Outbound Worker, which blocks the direct TCP connection this feature needs.
With the SMTP option set, deactivating the SMTP plugin or switching it to the default PHP mailer causes
`wp_mail_failed` without falling back to the platform mail queue. See the [live mail plugin results](../engineering/plugins.md#live-mail-feature-checks-2026-12-15) for the SMTP2GO API and WP Mail SMTP outcomes (#1754).

**Mail with no sender.** With no sender (a `workers.dev` site with no `MAIL_FROM`, for example), the default mail queue takes no message: `wp_mail()` returns false, `wp_mail_failed` fires, and Site Health shows a critical item (a recommendation when a plugin uses `pre_wp_mail`). This applies to releases after 0.8.0; in 0.8.0 and older, `wp_mail()` still returns true and the email is dropped. See [Turn on email](start-here.md#turn-on-email). A message that was already in the mail queue when the site lost its sender is not sent; the Worker log says so (`email-queue-no-sender`). A stored retry stays for its next try, and Site Health counts it when the tries run out. A demo site sends no mail on purpose, and its `wp_mail()` still returns true.

**SMTP port on Cloudflare.** Use port 465. A b-dosql send on port 587 failed once, cause unknown, and approach A has no passing run on 587 (#2622).

**Page cache plugins cannot write their cache.** There is no writable disk, and the Worker cache plus the zone cache already cover guest pages. See [Cloudflare does this](../engineering/plugins.md#cloudflare-does-this).

**Security plugins overlap the WAF and rate limiting only with a zone in front.** A `*.workers.dev` address has no rate limiting rule.

**Backup plugins are not covered yet.** Their rows say only that the plugin activates without breaking the site, not that a backup or a restore works.

## The 18 checked plugins

These are the first suite (2026-11-05). They are pinned and checked, so you can add them with `PLUGINS="slug slug"` when you deploy. Pinned does not mean it fits: see [How many plugins fit](#how-many-plugins-fit), which names the ones that are too big. The pinned versions are in the evidence file ([evidence](../../tests/plugins/suite.txt)).

| Plugin | Slug |
| --- | --- |
| Elementor | `elementor` |
| Yoast SEO | `wordpress-seo` |
| Contact Form 7 | `contact-form-7` |
| Classic Editor | `classic-editor` |
| LiteSpeed Cache | `litespeed-cache` |
| Site Kit by Google | `google-site-kit` |
| Akismet | `akismet` |
| WPForms Lite | `wpforms-lite` |
| All-in-One WP Migration | `all-in-one-wp-migration` |
| Wordfence | `wordfence` |
| WP Mail SMTP | `wp-mail-smtp` |
| Rank Math SEO | `seo-by-rank-math` |
| UpdraftPlus | `updraftplus` |
| Yoast Duplicate Post | `duplicate-post` |
| Duplicate Page | `duplicate-page` |
| Jetpack | `jetpack` |
| Really Simple SSL | `really-simple-ssl` |
| WPCode (Insert Headers and Footers) | `insert-headers-and-footers` |

## How many plugins fit

The limit is memory per request. It shows up on the heaviest admin pages. It is not a count of installed plugins.

The isolate cap is 128 MiB. On the Durable Object tiers, writes fail at about 117 to 119 MiB of WebAssembly heap (an estimate from #598 and #1022).

PHP's heap tracks the compiled scripts a request loads. The cost is about 38 KiB per compiled script (an estimate from #1022's mem-trace and #1253).

`post-new.php` with WooCommerce is the heavy page. From a fresh runtime, local runs peak at 107 to 115 MiB (#1022). On an older live build, the median is 118 MiB (#598, #724 r3). That median sits where writes fail.

WooCommerce accounts for about 28 MiB of that page (an estimate from #1022's bisect). Its block registration accounts for about 11 MiB of the page (an estimate from the same bisect). Without WooCommerce, the same page is about 81 MiB (an estimate from the same bisect).

A WooCommerce store has little room for more plugins on `post-new.php` today. The local peak is already near the band where writes fail. The older live median is inside that band.

A WordPress-only site has room for several typical plugins (an estimate). That room is the gap from about 81 MiB up to the write failure band.

What does not fit:

- All 18 suite plugins at once. Each of the 18 passes on its own. With all 18 active, the login request answered 1102 (the Worker exceeded its resource limits) at 118 MB of WebAssembly memory ([evidence](../research/approach-a.md)).
- Rank Math on a WooCommerce store. Requests reach 119 MiB, and every other request answers 503 (#279). #279 measured that on ggc-test on 2026-11-11, with WooCommerce 11.2.1, Rank Math 1.0.280, skyphusion-ai 0.6.2, mcp-adapter 0.7.1 and twentytwentyfive.
- A page builder in the editor. Elementor's editor memory is not measured yet (#758). The block editor already reaches this ceiling (#598).

Yoast SEO (67.94 MiB), All in One SEO (67.53 MiB) and Elementor (83.84 MiB) were over the 64 MiB Worker bundle limit, and SEOPress (63.05 MiB) was over the 62 MiB upload gate. Those figures were measured before remote packs (#279); not re-measured under the default remote packs (#634). Remote packs (SITE_REMOTE) became the default in #595.

#1022 remains open. It tracks the memory reset when `post-new.php` runs on a hot isolate. The separate cold boot file inventory issue, #1253, is closed.

## A hex or bit literal as a column default (#5292)

On a `char`, `varchar`, text, `enum`, `set`, integer, `decimal`, `float`, `double`, `bit`, `binary` or `varbinary` column, `DEFAULT 0x6162`, `x'6162'` and `b'...'` give the same value as in MySQL 8.4. Date, time and `year` columns keep the text of the literal. On a date or time column MySQL reads the bytes: `date DEFAULT 0x323032342D30312D3032` is `2024-01-02`. On a `year` column MySQL reads a number: `0x07E8` is 2024.

These cases differ:

- A default that MySQL refuses is not refused. No bytes on a number column, more than 8 bytes on a number column, and bytes that are not UTF-8 on a `utf8mb4` column are recorded as the text of the literal, as before. Zero bytes at the start do not count toward the 8: `0x000000000000000041` is recorded as 65. A number that is too large for the column is not refused either, as for a number in base 10.
- MySQL takes these, and they are recorded as the text of the literal: a NUL byte on a character column (`0x00`), bytes that are not UTF-8 on a `latin1` or `cp1251` column (`0xE9`), also after an introducer (`varchar(9) DEFAULT _latin1 0xE9`), and a literal with a character set introducer on a number column (`int DEFAULT _utf8mb4 0x3132`).
- The bytes are read as UTF-8 for each character set and introducer (`ucs2`, `utf16`, `_latin1`, `_ucs2`).
- A default of 2^63 or more on a `bit` or `bigint unsigned` column is recorded, but an `INSERT` without the column does not write it. On a table with rows, `ALTER TABLE ... ADD COLUMN` with a default of 2^63 or more on a `bit` or integer column answers error 1235 and changes nothing. This is also so for a default in base 10.
- In `CREATE TABLE`, a `bit(64)` default in base 10 of 2^63 or more is recorded as 2^63-1.
- With Deno, which runs each statement alone, and on D1 and Bunny Database for a table whose record has other column names than the table, `ALTER TABLE ... ADD COLUMN` on a table with rows can fail after the column is recorded: `int DEFAULT _utf8mb4 0x3132`, `varchar(9) DEFAULT (0x6162)`, `int DEFAULT (0x41)`, `int DEFAULT x''` ([#5264](https://github.com/skyphusion-labs/pagefeather/issues/5264)). The table does not have the column, and a later change fails with `no such column`. Run `ALTER TABLE t DROP COLUMN c` to remove the record, before any other change to the table. If a later `ADD COLUMN ok` also failed, drop both in one statement: `ALTER TABLE t DROP COLUMN c, DROP COLUMN ok`.
- A table that was made with an older version keeps the text of the literal. Run `ALTER TABLE t ALTER c SET DEFAULT ...` again.

## A primary key column after `MODIFY` and `CHANGE` (#5263)

A primary key column stays `NOT NULL`, as in MySQL. `MODIFY a int NULL` and `DEFAULT NULL` for such a column fail with error 1171, as in MySQL.

An older version could make such a column nullable. The next `MODIFY` or `CHANGE` of the table repairs it. If a row has NULL in the column, that statement fails with error 1138 and changes nothing: change or remove the row first.

## LAST_INSERT_ID() on the built-in database (#5091)

The built-in database option has no `LAST_INSERT_ID()` of its own. Pagefeather adds it to the SQLite driver. It does not answer all that MySQL answers. When it cannot answer, the statement fails with an error. It does not give a guess.

`LAST_INSERT_ID()` gives the value of this PHP request. It works after an `INSERT` or `REPLACE` that does not give the `AUTO_INCREMENT` column a value. The table must not be temporary. It fails after these statements, until a later statement sets a value:

- a statement that gives the `AUTO_INCREMENT` column a value
- an `ON DUPLICATE KEY UPDATE` without one of the forms below
- an `INSERT IGNORE` of more than one row that adds more than one row
- a counter `UPDATE` that changes more than one row

`LAST_INSERT_ID(expr)` works in these forms only. In other places it is an error, also in a `SELECT`.

- `UPDATE t SET counter = LAST_INSERT_ID(expr)`: one table, an integer column, as the first assignment.
- `INSERT ... VALUES (one row) ON DUPLICATE KEY UPDATE id = LAST_INSERT_ID(id)`: `id` is the `AUTO_INCREMENT` column, as the first assignment.
- The same upsert with `id = IF(condition, LAST_INSERT_ID(id), LAST_INSERT_ID(0) + id)`. WooCommerce uses this form for the QR code login of its mobile app.

The upsert forms need an `INSERT` that does not list the `AUTO_INCREMENT` column. With `ANSI_QUOTES`, `"id"` is that column too, as `id` is.

These upsert forms always answer 1 affected row, also when no value changes. A different upsert that changes no row keeps the value of `LAST_INSERT_ID()`, as MySQL does. In the counter form, `expr` must be a whole number that fits the column. In a later assignment of a statement with `LAST_INSERT_ID(expr)`, `LAST_INSERT_ID()` is an error.

The last form runs up to two statements for one call. If other requests change the row between them, the driver tries three times and then fails. On a failure the other assignments of the statement can be saved, so a rate limit counter can count an attempt that the caller refuses.

## Foreign keys and table changes (#5230, #5236)

**A key that a foreign key needs cannot be dropped, on every database option.** `ALTER TABLE ... DROP INDEX`, `DROP PRIMARY KEY` and `DROP INDEX ... ON` answer error 1553, as MySQL does, before anything changes. A drop is made when another key can serve the foreign key: a `UNIQUE` key on the same columns for the referenced table, or a key that starts with the same columns for the table that has the foreign key. You can also drop the foreign key in the same `ALTER TABLE`. `KEY`, `UNIQUE KEY`, `PRIMARY KEY` or `SERIAL` written on a column does not count as the other key; add the key as its own action.

**`ADD FOREIGN KEY` checks the rows first (#5246).** When a row has a value in every column of the new key and the other table has no such row, the statement answers error 1452 before anything changes, as MySQL does. With `SET FOREIGN_KEY_CHECKS = 0` the rows are not checked, so an import of a dump works: Bunny Database and Deno keep a row with no parent, as MySQL does. D1 keeps foreign keys on and refuses the change of a table that has such a row, with `FOREIGN KEY constraint failed`; the record of the table then shows the key and the table does not have it (#5245). A `MODIFY` or `CHANGE` of a column of a key that is there, on the table or on the one it points to, is checked the same way; a row that had no parent before does not stop it. Values that MySQL takes as equal only through a collation or a date conversion (`'É'` and `'é'`, or `'a '` and `'a'` with `utf8mb4_unicode_520_ci`) count as different here and are refused, because SQLite could not hold the key. When the same statement adds the column of the new key with a default that is not a constant, such as `CURRENT_TIMESTAMP`, or adds the column that a key of the table to itself points to, and the table has rows, it answers error 1235: use two statements. These 1452 and 1235 answers are for D1, Bunny Database and Deno; on b-dosql the object checks the rows itself and answers `FOREIGN KEY constraint failed`, with nothing changed. On D1, Bunny Database and Deno, with `FOREIGN_KEY_CHECKS = 1`, a new key to a table that is not there answers error 1824, and a column of a key that a `MODIFY` or `CHANGE` makes `AUTO_INCREMENT` answers error 1832. With `FOREIGN_KEY_CHECKS = 0`, Bunny Database and Deno accept a new key to a table that is not there. D1 fails it, also on an empty table and for a new column, and leaves the key in the record (see [A copy table that a stopped table change left](#a-copy-table-that-a-stopped-table-change-left-5245)). A new key over a column that the same statement makes `AUTO_INCREMENT` answers error 1452 when a row has NULL there: the copy gives such a row a number that cannot be read before. MySQL accepts that statement when each of those numbers has a parent: give the NULL rows a value first (#5289).

**A column of a foreign key stays (#5289).** `DROP COLUMN` of a column of a key, or of a column that a key points to, answers error 1828 or 1829 and changes nothing, also when the same statement adds the name again, and also with `SET FOREIGN_KEY_CHECKS = 0`. Drop the foreign key first, or in the same statement.

**`NOT NULL` and a new column type over rows that are there (#5300).** As in MySQL, `ADD COLUMN x int NOT NULL` with no `DEFAULT` gives the rows that are there the implicit value of the type: 0, an empty string, the first member of an `enum`, the zero date. On a table with rows, a new `date` or `datetime` column in a strict mode with `NO_ZERO_DATE` answers error 1292, `DEFAULT NULL` on such a column answers error 1067, and a spatial column, which has no implicit value, answers error 1138. `MODIFY` or `CHANGE` to `NOT NULL` over a row with NULL answers error 1138 in a strict mode, and writes the implicit value in a mode that is not strict (for a `timestamp`, the time of the statement). These answers come before anything changes.

Before this repair, such a statement could fail on D1, Bunny Database and Deno and leave the list of columns wrong. One statement that undoes every part of the failed one repairs it:

- Drop every column that it added, and a foreign key or unique key that it added, in one statement: `ALTER TABLE t DROP FOREIGN KEY fk, DROP INDEX uk, DROP COLUMN x, DROP COLUMN y`.
- After a `MODIFY ... NOT NULL`, give the column `NULL` again: `ALTER TABLE t MODIFY a int NULL, DROP COLUMN x`.
- After a `CHANGE b c`, change the name back: `ALTER TABLE t CHANGE c b int, DROP COLUMN x`. It answers `no such column: c` and repairs the list. `DROP COLUMN x` alone does not work.
- A column that has a number type over text that is stored: `MODIFY` it back to the text type.

These differ from MySQL:

- A value that a number column cannot hold stops the statement before anything changes, in each SQL mode. A text that is not a number answers error 1366 in a strict mode and error 1235 otherwise. A number with a fraction (`'1.5'` to `int`), a number past the range of `bigint` and a binary value answer error 1235. MySQL converts some of these. Change the values with `UPDATE` first.
- `MODIFY` or `CHANGE` to `NOT NULL` over a NULL in a column of a unique key answers error 1138 in each SQL mode. MySQL accepts it when one row has NULL.
- `ADD PRIMARY KEY` over a column with NULL answers error 1138 in each SQL mode. MySQL writes 0 in a mode that is not strict. A primary key of one column that the same statement makes `AUTO_INCREMENT` numbers the rows, as in MySQL. A primary key of more than one column does not.
- A new `binary(n)` column holds an empty value, not n zero bytes.

**`CHANGE` with a new name renames the column in the foreign keys too (#5274),** on the table that has the key and on the table that it points to, as MySQL does. D1 cannot change a table that a key points to (see below). Two cases are different from MySQL. On b-dosql, when a row already has no parent, a new name for the column that its key points to answers `FOREIGN KEY constraint failed` and changes nothing: give the row a parent, or remove it, first. A `CHANGE` of a column that a key points to, to the name of a column that the same statement drops, is error 1235: drop the column in a statement before.

An `ADD COLUMN` of a name that a later `CHANGE` of the same statement frees, such as `ADD COLUMN n int, CHANGE n m int`, is error 1235, before anything changes: write the `CHANGE` first. The same is true for a name that a later `DROP COLUMN` frees, such as `ADD b int, DROP b`: write the `DROP` first. MySQL accepts both orders.

Before this repair, on Bunny Database and Deno, a `CHANGE` with a new name of a column that a key points to changed the table, answered an error, and left each write to the two tables failing with `foreign key mismatch`. To repair it, give the column its old name again, with its definition: `SET FOREIGN_KEY_CHECKS = 0`, then `ALTER TABLE p CHANGE new_name old_name int NOT NULL`, then `SET FOREIGN_KEY_CHECKS = 1`. After a table change that stopped between two new names, give back one column in each statement: one statement with both is error 1235. A statement can answer an error and repair the record all the same, so run the next one. A `CHANGE` of the column that has the key changed only the record: see [A copy table that a stopped table change left](#a-copy-table-that-a-stopped-table-change-left-5245), "A new name is only in the record".

With Deno, which runs each statement alone, a `CHANGE` that gives a column of a foreign key a new name, while another `CHANGE` of the same statement takes its old name, is error 1235 and changes nothing: use one `CHANGE` in each statement. The column can be on the table that has the key or on the table that it points to. A change of letter case only is not such a form. D1 and Bunny Database run such a statement as one batch, when the `CHANGE` that frees the name comes first (`CHANGE y r int, CHANGE x y int`): D1 on the table that has the key, Bunny Database also on the table that it points to. Both answer 1235 and change nothing for the other order, for a swap, and for a table whose record has other column names than the table. D1 cannot change a table that a key points to, also a table with a key to itself (see "On D1, a table that a foreign key points to cannot be changed" below).

With Deno, which runs each statement alone, a `CHANGE` with a new name of a column of a foreign key can stop after the table has the new name and before the record of the key has it. The columns then have the new name, an index can be missing, and a later change answers `unknown column "x" in foreign key definition`. To repair it, run the reverse `CHANGE`, then your change again. Write several reverse `CHANGE` in ONE statement, with the last part first: the reverse of `CHANGE y r int, CHANGE x s int` is `CHANGE s x int, CHANGE r y int`. On a table that a key points to, where that answers 1235 and says `use one CHANGE in each statement`, do that. If your change also had `DROP COLUMN`, do not write the `DROP COLUMN` again: that column is gone. Do not add a column with the old name before the repair. On D1 and Bunny Database such a change is one batch and does not stop halfway. A stop can also leave a new name only in the record, also there with an older version. Then write only the reverse `CHANGE` of each new name that `SHOW COLUMNS` shows: it answers `no such column` and repairs the record (see "A new name is only in the record" below). For another name, it answers 1054. Then run your change again.

**A new foreign key needs its columns and a key to point to (#5310).** `ALTER TABLE ... ADD FOREIGN KEY` answers error 1072 for a column that the table will not have, 3734 for a column that the other table does not have, and 6125 when no `PRIMARY KEY` or `UNIQUE` key is on just the columns that it points to. `ADD` or `CHANGE` that gives the table one column name two times is error 1060. These come before anything changes, also with `SET FOREIGN_KEY_CHECKS = 0`, as on MySQL.

**On D1, a table that a foreign key points to cannot be changed.** A table change copies the table and drops the old one. D1 ignores `PRAGMA foreign_keys = OFF`, so that drop would delete or change the rows that point to the table (measured on hosted D1 on 2026-12-31). The driver reads the setting back, and where it did not change, it answers error 1235 before anything changes. This covers `ALTER TABLE`, `ADD INDEX` and `DROP INDEX` in it, for every `ON DELETE` action, also when no row points to the table. It also covers an `ALTER TABLE` that adds a foreign key from the table to itself. `OPTIMIZE TABLE` reports the same error in its result row. A copy that a stopped table change left (`_wp_sqlite_tmp_...`) counts as a table that points to it only when the copy has rows. WordPress cannot drop such a copy: see [A copy table that a stopped table change left](#a-copy-table-that-a-stopped-table-change-left-5245).

- Drop the foreign key first, and add it again after the change.
- Two tables with foreign keys to each other cannot be changed this way: to drop one key is a change of a table that the other key points to.
- A table with a foreign key to itself cannot be changed this way, because dropping that key is a change of the same table.
- `CREATE INDEX` and `DROP INDEX ... ON` do not copy the table and still work. `DROP INDEX` of the `PRIMARY` key does copy it.
- `DISABLE KEYS` and `ENABLE KEYS`, alone, change nothing and still work.
- A table that has a foreign key, and that no key points to, can be changed.
- WordPress core and WooCommerce 11.4.2 create no foreign key.

Bunny Database and Deno turn the setting off, so these changes work there and keep the rows (Bunny Database measured on 2026-12-31). Bunny Database does it inside the one batch of the change; Deno does it one statement at a time. The built-in database (b-dosql) is described in the next section.

**`TRUNCATE TABLE` of a table that a foreign key of another table points to answers error 1701 (#5242),** as MySQL does, before anything changes. A table whose only foreign key points to itself is emptied. With `SET FOREIGN_KEY_CHECKS = 0` the table is emptied and the rows that point to it stay, as on MySQL, where the database can turn the keys off. D1 cannot. b-dosql turns them off the same way as for a table change, and commits the earlier writes of the request first. Where the keys stay on, the statement runs only when no table that points to it has a row, and answers 1701 when one has. With a foreign key that SQLite cannot use, it can answer SQLite's error also when no child has a row (see `SET FOREIGN_KEY_CHECKS = 0` below). In the same places, a table with a foreign key to itself that has no `ON DELETE` action, or `RESTRICT`, fails with `FOREIGN KEY constraint failed` while its rows point to each other, and keeps its rows. For what else the setting does, see `SET FOREIGN_KEY_CHECKS = 0` below (#5194).

## A copy table that a stopped table change left (#5245)

With Deno a table change is several statements, and on D1 and Bunny Database `DROP INDEX ... ON`, `OPTIMIZE TABLE` and `REPAIR TABLE` are too. It copies the table to `_wp_sqlite_tmp_<table>_<13 characters>`, drops the table and renames the copy. A change that fails or stops can leave the copy.

- An empty copy is removed when its change fails with an error. A later change of the same table removes an empty copy that is more than one hour old.
- A copy with rows is never removed. It can be the only data.
- When the table is gone, the copy stays, also when it is empty.
- A failed or stopped change can also leave Pagefeather's record of the table wrong. To remove the copy does not repair the record.

**The record of a table after a failed change.** On D1 and Bunny Database, an `ALTER TABLE` that copies the table no longer does this: see [A table change on D1 and Bunny Database](#a-table-change-on-d1-and-bunny-database-5264). The repairs below are for a record that an earlier change left, for the other statements on D1 and Bunny Database, and for Deno. Pagefeather keeps a record of each table's columns and keys, and writes it before it changes the table. When the change fails or stops, the record can describe a change that did not happen. Then an `INSERT` without a column list, and a later `ALTER TABLE`, can fail, for example with `no such column`. Repair it before any other change of the table, because each further failed change adds to the record. In the statements below, `t` is the table.

First make a backup (see below), and export with `SELECT` in the SQL console the values of each column that the failed statement named. Then compare the real columns with the record, the letter case of each name too: run `SELECT name FROM pragma_table_info('t');` in the SQL console of the database, and `SHOW COLUMNS FROM t` in WordPress (`$wpdb->get_results()`). When both lists have the same names, do not add or drop a column. Run the `ALTER TABLE` statements below as queries in WordPress (`$wpdb->query()`).

- **A new name is only in the record** (a failed or stopped `CHANGE n m int`, also `CHANGE n N int`, which changes only the letter case): run the reverse, `ALTER TABLE t CHANGE m n int`, with the old definition, and with the old position (`FIRST` or `AFTER`) when the failed statement gave one. It answers `no such column: m` (when only the letter case differs, it answers ok), and the record has the name `n` again. Do not drop `m`: that deletes the real column `n` and its values. After a failed or stopped `RENAME COLUMN n TO m`, run `ALTER TABLE t RENAME COLUMN m TO n`: the same answers and the same rule.
- **Do not write `DROP COLUMN z, CHANGE y z` in one statement** with Deno, on a table with data that you need: after a stop, the values of `y` can be lost ([#5349](https://github.com/skyphusion-labs/pagefeather/issues/5349)). Use two statements, in this order:
  1. Make a backup (see below), and export with `SELECT` in the SQL console the primary key and `y`.
  2. Run `ALTER TABLE t DROP COLUMN z`. Go on only when it answered ok and `SELECT name FROM pragma_table_info('t');` in the SQL console shows no `z`.
  3. Run `ALTER TABLE t CHANGE y z int`, with the definition of `y` in place of `int`.

  If one of the two statements stops or answers an error, do not run it again, and do not run another `ALTER TABLE` or `OPTIMIZE TABLE` on `t`. Restore the backup, then start again. For these two statements this rule comes before the other points of this section and before the steps for a copy, also when the table is gone. A restore loses each write after the backup, so stop writes to the site before step 1.

  On D1 and Bunny Database the statement is one batch, so it is all or nothing: after a stop the table is as before, or the change is complete. The warning still applies on D1 and Bunny Database to a table whose record has other column names than the table (see [A table change on D1 and Bunny Database](#a-table-change-on-d1-and-bunny-database-5264)).
- **A column that the failed statement added is only in the record** (`ADD COLUMN w`): run `ALTER TABLE t DROP COLUMN w`, then add the column again. Never drop a column that the real table has: its values are deleted.
- **A column is only in the real table** (a failed or stopped `DROP COLUMN n`): this cannot be undone in the record. `ADD COLUMN n` makes an empty `n` and deletes the values. Each later change of the table, also a repair, removes `n`: keep the export of its values.
- **One statement changed more:** undo the parts in one statement, the last part first, and give the old position (`FIRST` or `AFTER`) of each column for which the failed statement gave one. For example, after `ADD COLUMN w int, CHANGE n m int` run `ALTER TABLE t CHANGE m n int, DROP COLUMN w` (it answers `no such column: m` and repairs the record). Then add a dropped column again. At the end, compare each column that the failed statement named with the export, and put back the values that differ.
- **A failed or stopped `MODIFY` or `CHANGE` that keeps the name** leaves both lists the same, and the record has the new type. The next change of the table applies it. To undo it, run `ALTER TABLE t MODIFY m int`, with the old definition.
- **Failed changes left two or more CHECK or FOREIGN KEY constraints that the rows break.** On D1, drop all of them in one `ALTER TABLE`, for example `ALTER TABLE t DROP CONSTRAINT a, DROP FOREIGN KEY b`. A statement that drops only one of them fails on the others and changes nothing.
- **A refused rename of `t` to `new`:** the record has the name `new`. Run `ALTER TABLE new RENAME TO t`. It answers that `new` does not exist, and the record has the name `t` again. Do not run `DROP TABLE new`: it removes the record, and `t` stays without one.

WordPress cannot read, change or drop a copy. Use the SQL console of the database itself. On D1, that is the console in the dashboard, or `npx wrangler d1 execute <database> --remote --command="..."`. Do not read with `--file`: it shows no rows of a `SELECT`. Make a backup before you change anything (D1: `npx wrangler d1 export <database> --remote --output=backup.sql`).

A copy can belong to a change that runs now. Use these steps only for a copy that is more than one hour old, or when nothing changes tables. The first 8 of the 13 characters at the end of a copy's name are the time it was made, in seconds, in hex.

A stopped rename that changes only the case of a name (`foo` to `Foo`) leaves `_wp_sqlite_tmp_<13 characters>`, with no table name in it. Step 1 does not list it. It is the table itself: find its name with `SHOW TABLES` in WordPress, and rename it as in step 3.

1. List the copies, the table of each one, and whether that table is there (1) or gone (0):

```sql
SELECT name, substr(name, 16, length(name) - 29) AS of_table, EXISTS (SELECT 1 FROM sqlite_master t WHERE t.type = 'table' AND t.name = substr(c.name, 16, length(c.name) - 29) COLLATE NOCASE) AS table_is_there FROM sqlite_master c WHERE type = 'table' AND substr(name, 1, 15) = '_wp_sqlite_tmp_' AND length(name) > 29;
```

2. Look at the rows of the copy before you decide. Replace `COPY_NAME` with a name from step 1:

```sql
SELECT count(*) FROM "COPY_NAME";
SELECT * FROM "COPY_NAME" LIMIT 20;
```

3. **The table is gone (0):** first make sure that it is gone, and run no statement on it before this step: such a statement can leave one more copy, which is empty. When there are two or more copies of the table, take the one made by the statement after which the table was gone: the first 8 of the 13 characters give its time, and the copy with the higher 13 characters is the newer one. A newer copy that is empty can come from a later statement on the missing table: do not take it. An older copy comes from an earlier change, and its rows can be old: do not take it only because it has rows. If you do not know the time of the statement, compare the rows of the copies with your backup. Give that copy the table's name. Replace `TABLE_NAME` with `of_table`. The rows are back, but the table's indexes are not. To make them again, run the query `OPTIMIZE TABLE TABLE_NAME` in WordPress (`$wpdb->query()`, or a plugin that runs SQL in wp-admin).

```sql
ALTER TABLE "COPY_NAME" RENAME TO "TABLE_NAME";
```

4. **The table is there (1):** compare the rows of both. Remove the copy only when you have a backup and the table holds what you need:

```sql
DROP TABLE "COPY_NAME";
```

## Generated columns on the built-in database (#5282)

The built-in database cannot make a generated column: `CREATE TABLE` and `ALTER TABLE` with `AS (...)` fail with error 1235 before a change.

An import of a dump with a generated column stops too, and names each one (#5286); see [the import rules](../../deploy/import/README.md#rules-and-limits). This section also holds for D1, Bunny Database and Deno. A table that an older release made keeps its plain column with NULL.

## A table change on the built-in database (#4863, #5149)

On b-dosql the driver changes a table as a copy, a drop and a rename. These writes, and the writes of `CREATE TABLE`, `DROP TABLE` and index changes, run in one transaction. A PHP error or a refused statement leaves the table and its rows as they were. A rebuild also keeps the rows of tables that point to the table with a foreign key.

What this does not cover:
- The D1 and Bunny Database options, and Deno. For `ALTER TABLE` on D1 and Bunny Database see the next section. Each other change runs each statement alone, as before. A stop between two statements can leave a site without the table. For a parent of a foreign key see "Foreign keys and table changes".
- The driver's own record of the columns and indexes, without the request frame. The record is written before the table. In a web request on b-dosql with `REQUEST_FRAMES` on, a change that starts through `$wpdb` commits together with that record, and a refused or stopped change undoes it. It can still be left with a column or an index that the table does not have, and later changes of that table can then fail:
  - in a WP-CLI command, with `REQUEST_FRAMES` off, or for a statement that does not pass the `$wpdb` query filter, when PHP stops during the change;
  - when the undo itself fails (the Workers Log line `ddl-undo-failed`).

  The table and its rows are whole in each case.
- In a cron run, after a send and before the next job, a PHP stop inside a table change can still leave that record ahead of the table. We measured this at 8 of 19 stop points, the same as before this change.
- The foreign key check of a child table whose key no longer matches its parent table. SQLite cannot check such a table, so a change does not compare it.
- A change that repairs one broken foreign key row and breaks another row of the same key. The check compares the number of broken rows of each key, not the rows.
- A new `AUTO_INCREMENT` value in the same statement. It is set after the list, so a stop directly after the list leaves it not set.
- A statement over 100 KB, for example a very long default value. The object refuses it, and then nothing of the table changes.

**A statement inside an unfinished table change.** Code of an error handler or a destructor can run a statement while a table change has not ended. That statement can see the table half changed, and a second table change or a send from there can leave the table and its description different. This is rare: see [#5201](https://github.com/skyphusion-labs/pagefeather/issues/5201).

## `REFERENCES` on a column with PRIMARY KEY or UNIQUE (#5181)

The driver refuses `CREATE TABLE` with a column such as `pid int PRIMARY KEY REFERENCES p (id)`, or the same with `UNIQUE`, with a syntax error. MySQL 8.4 (measured on 8.4.13) accepts it and makes no foreign key; MySQL 9 can differ. Remove `REFERENCES`, or write the key as `FOREIGN KEY (pid) REFERENCES p (id)`.

The driver refuses `CREATE TABLE` with `[AS] SELECT`, with or without a column list (#5287). `CREATE TABLE IF NOT EXISTS` on a table that is there answers ok and adds no row, as MySQL 8.4 does.

## Column position after `ALTER TABLE` (#5192)

`ALTER TABLE ... FIRST` and `AFTER` move the column. A table that was altered before this repair keeps the order it has; nothing reorders it. To move such a column, run the `ALTER TABLE ... MODIFY ... AFTER` again. Read `SHOW COLUMNS FROM` the table before you use an `INSERT` with no column list.

## `SET FOREIGN_KEY_CHECKS = 0` (#5194)

On the built-in database the setting works for the PHP session that sets it: a row can be written before its parent row or parent table, a parent can be changed, deleted or dropped, and no `ON DELETE` or `ON UPDATE` action runs. Setting it to 1 again does not check the rows that are there, as in MySQL. Each such write that can meet a foreign key waits until the storage has saved the writes before it. A write that needs the keys off took about 34 ms on a hosted object ([measured 2027-01-01](https://github.com/skyphusion-labs/pagefeather/pull/5275#issuecomment-8284081705): 1,000 child rows before their parents took 34 s; with the parent rows there first, under 0.1 s), so put parent rows first in a large import. `UPDATE`, `DELETE` and `REPLACE` of a table with a foreign key take the same path each time, so they pay it too (read from the code, not timed).

- **D1, Bunny Database and Deno keep the checks on.** The statement answers ok and `SELECT @@FOREIGN_KEY_CHECKS` reads 0, but a row that breaks a foreign key is refused, and `ON DELETE` and `ON UPDATE` actions run.
- **After `DROP TABLE` of a parent, an `INSERT` or `DELETE` on its child, and an `UPDATE` of the key column, fail until the parent is there again**, with the error `no such table: main.` and the name of the parent. An `UPDATE` that does not change the key column works, as in MySQL. MySQL answers error 1452 to an `INSERT`, or to an `UPDATE` of the key column, with a value that is not NULL, and takes the other writes.
- **On D1, Bunny Database and Deno, a `TRUNCATE TABLE` that meets a foreign key SQLite cannot use** (no parent table, or no unique key on the parent columns), also a key of an empty child table, answers SQLite's error.

## `DROP TABLE` with a foreign key on the table itself (#5189)

`DROP TABLE` works for a table whose own foreign key points at its rows, and for a parent named before its child in one statement. Two tables that point at each other, both with rows, are still refused. So is a table with a key on itself in a `NOT NULL` column that also has a key on another table. A refused `DROP TABLE` of one table changes no row. Drop one of the two keys first.

## Renaming a table or an index (#5188)

`RENAME TABLE`, `ALTER TABLE ... RENAME TO` and `RENAME INDEX` work. A foreign key or `CHECK` name that was generated, such as `t_ibfk_1`, follows the table, as in MySQL. These are refused and change nothing: `ALTER TABLE ... RENAME TO` with another change in the same statement (use two statements; a table `COMMENT` is allowed), a rename into another database, and `RENAME INDEX` of the primary key. On the D1 and Bunny Database options, and on Deno, `RENAME INDEX` with another kind of change in the same statement is refused too (error 1235; use two statements), while several `RENAME INDEX` clauses alone work. There a rename runs one statement at a time: a stop between two of them, or a refusal that cannot be seen before the first write (for example a view on a missing table), can leave it half done. After a failed `CREATE INDEX` of such a rename, the index can be missing until the next `ALTER TABLE` of the table. The same modes can lose the connection in the short time after the last catalog write of a rename. The statement is refused, but the catalog has the new name and SQLite the old one. After such an error on an index rename, a second index-only statement can act on the wrong index, and a `UNIQUE` key can be missing. Run an `ALTER TABLE` that changes a column before another index statement: it makes the indexes again. If a duplicate is stored by then, `ADD COLUMN` adds the column but fails with a `UNIQUE` error: remove the duplicate, then use `MODIFY` on a column. After such an error on a table rename, no `ALTER TABLE` or `RENAME` repairs it. The rows are still under the old name: copy them out with `SELECT`, or restore a backup. After you change the table prefix with a rename, also set `WP_TABLE_PREFIX` in the deployment.

## Other `ALTER TABLE` actions (#5188)

These actions give an error or result rows, and they change nothing, also when other actions are in the same statement. The answers are those of MySQL 8.4, except error 1235: MySQL does those actions, and this driver cannot.

- `MODIFY` or `CHANGE` of a column that the table does not have: error 1054. A column that `DROP`, `CHANGE`, `MODIFY` or `RENAME COLUMN` already took in the same statement is not there for a second one.
- A column name with a table name, such as `MODIFY t.b bigint`: error 1064.
- `DROP`, `TRUNCATE`, `EXCHANGE`, `DISCARD` and `IMPORT PARTITION`: error 1505, because no table here has partitions. `ANALYZE`, `CHECK`, `OPTIMIZE` and `REPAIR PARTITION` give that message in result rows. They always report a table with no partitions, also after `PARTITION BY`.
- `DISCARD TABLESPACE`, `IMPORT TABLESPACE` and `ALTER COLUMN ... SET INVISIBLE`: error 1235.
- `SECONDARY_LOAD` and `SECONDARY_UNLOAD`: error 3889.

`ALTER TABLE ... COMMENT` changes the table comment. In a strict SQL mode, a comment of more than 2048 characters is error 1628. In a mode that is not strict, as WordPress uses, the comment is cut to 2048 characters. MySQL gives a warning there; this driver gives none.

These are also refused before the first change, as MySQL does:

- `DROP` of a column that the table does not have, or of one column two times: error 1091.
- `ALTER INDEX` of an index that the table does not have when the statement starts, or that the same statement drops: error 1176.

`RENAME COLUMN` renames a column. `ALTER CHECK` and `ALTER CONSTRAINT` with `ENFORCED` or `NOT ENFORCED` change a `CHECK`. `ENFORCED` is error 3819 when a row breaks the `CHECK`. A name that is not there is error 3821 (3940 for `ALTER CONSTRAINT`), and the name of a key is error 3941. A rename of a column that a `CHECK` uses is error 3959, and a new name that another column has is error 1060.

These are error 1235 here, and MySQL does them:

- `ENFORCED` together with `MODIFY` or `CHANGE` of a column of that `CHECK`. Use two statements.
- `RENAME COLUMN` together with any other change in the same statement. Use separate statements.
- `RENAME COLUMN` of a column that a foreign key points to. Drop that foreign key first.
- On D1, Bunny Database and Deno: `RENAME COLUMN` parts that swap names, or give a column the old name of another. Use separate statements and a third name.
- `CHANGE` to the name of a column that the statement drops, when a `CHECK` or a foreign key uses that column. Drop them and the column in a statement before this one. (For a foreign key that stays, the answer is error 1828, as in MySQL.)
- `CHANGE` to the name of a column that a later part of the statement renames or drops, such as a swap of two names. Use separate statements, and a third name for a swap.
- `DROP COLUMN` of a column that an enforced `CHECK` uses. Drop the `CHECK` first, or in the same statement. (MySQL drops a `CHECK` of one column with the column, and gives error 3959 for a `CHECK` of more columns.)

These answer ok and have no effect, because the rows and the answers of queries do not change: `PARTITION BY` (in `CREATE TABLE` and in `ALTER TABLE`), `ADD`, `COALESCE`, `REORGANIZE` and `REBUILD PARTITION`, `REMOVE PARTITIONING`, `ALTER INDEX ... INVISIBLE`, and `INVISIBLE` on a column in `CREATE TABLE` and in `ADD`, `MODIFY` and `CHANGE`. The column stays visible, so `SELECT *` gives it. A MySQL dump of tables with generated invisible primary keys can still be imported.

`CREATE TABLE IF NOT EXISTS` on a table that is there answers ok also where MySQL 8.4 answers an error: a `SELECT` or `LIKE` source table that is not there (1146), and `LIKE` the table itself (1066). Nothing changes.

## Keys written in a column definition (#5243)

`UNIQUE KEY` on a column is `UNIQUE`, `KEY` on a column is the primary key, and a second primary key answers error 1068, as in MySQL. `SERIAL` makes its unique key.

A table made before this repair keeps the keys that were recorded. Nothing changes it. Read `SHOW INDEX FROM` the table:

- If `UNIQUE KEY` made a column the primary key, first remove the rows that hold a value of `v` two times, then run `ALTER TABLE t DROP PRIMARY KEY, ADD UNIQUE KEY v (v)`. The column stays `NOT NULL` until you `MODIFY` it.
- If a `SERIAL` column has no key, add it with `ALTER TABLE t ADD UNIQUE KEY id (id)`.
- A table with a one-column primary key, and an `AUTO_INCREMENT` column that is a different column, can hold the same primary key two times. The next `ALTER TABLE` makes the key and fails if it finds such rows. Remove them first.

On a database that holds such rows, `ALTER TABLE`, `RENAME TABLE`, `OPTIMIZE TABLE` and `REPAIR TABLE` answer error 1062 before they change something. `OPTIMIZE` and `REPAIR` give the error in their result rows.

Differences from MySQL:

- `MODIFY` or `CHANGE` with `UNIQUE` or `SERIAL` adds no key to a column that has a one-column unique key. MySQL adds a second key (`id_2`). The rows that the table accepts are the same.
- `MODIFY v int UNIQUE, DROP INDEX v` is refused, because it would leave no key. Write `DROP INDEX v, MODIFY v int UNIQUE`.
- A column that is `PRIMARY KEY` and also `UNIQUE` or `SERIAL` stores only the primary key.
- `SERIAL DEFAULT VALUE` is refused.
- One `ALTER TABLE` that has `UNIQUE` or `SERIAL` on a column, has a `DROP INDEX`, and also drops or renames a column is refused (error 1235). Use separate statements.

A foreign key that points to a `_bin` primary key, of a table that has a different `AUTO_INCREMENT` column, fails at each write. This was so before this repair too.

- You cannot remove `AUTO_INCREMENT` from such a table while two rows differ only in letter case in a `_bin` key column: error 1062, and nothing changes. MySQL accepts the change.
- An `ALTER TABLE` that makes a primary key with a new column that has `DEFAULT (RAND())` can answer error 1062, and nothing changes.

## Character set and collation on the built-in database (#5188, #5258)

The database records the character set and collation of a table and of its columns, as MySQL 8.4 does. `SHOW CREATE TABLE`, `SHOW TABLE STATUS`, `SHOW FULL COLUMNS` and `information_schema` give that record.

- A column with no character set or collation of its own takes the collation of the table.
- `ALTER TABLE ... CHARACTER SET` and `COLLATE` change the table only. Columns that are there keep their own.
- `ALTER TABLE ... CONVERT TO CHARACTER SET` changes the table and each text column. A binary column stays.
- In the table options of `ALTER TABLE` and in `CONVERT TO`, a wrong name changes nothing: error 1115, 1273, 1253 or 1302. `CREATE TABLE` and a column definition accept such a name. `CREATE TABLE` does not record an unknown character set of the table. It records an unknown collation.

**The record does not change how the database compares text, with one exception.** Text comparisons and unique keys ignore the case of the letters A to Z, also in a column with a `_bin` or `_cs` collation. No stored row changes. The exception is a primary key that is an index of its own, because the `AUTO_INCREMENT` column is another column. That index keeps the case of the letters when its column has a `_bin` or `_cs` collation.

A column of such a key takes a `_bin` or `_cs` collation only when its own definition names it, or has the `BINARY` attribute. The collation of the table and `CONVERT TO` do not give it one. Thus such a key ignores the case of the letters if the column does not name its collation, and the record of the column shows that. A column that is recorded `_bin` or `_cs` already keeps its collation. When `CONVERT TO` gives another character set to a column that ignores the case, the column takes the default collation of that character set.

A statement that makes it ignore the case again is error 1062 when two rows differ only there, and changes nothing.

These are different from MySQL:

- `CONVERT TO CHARACTER SET binary` is error 1235. A column with `CHARACTER SET binary` keeps its type.
- `CONVERT TO` is also error 1235 with a separate `CHARACTER SET` or `COLLATE` table option, and with a column that has the `BINARY` attribute.
- MySQL answers error 3780 when `CONVERT TO` changes the collation of one side of a foreign key. This database answers ok.
- A foreign key points at a primary key that is an index of its own. A statement that makes that key start to keep the case of the letters is error 1235, and changes nothing. An example is `MODIFY` with `COLLATE utf8mb4_bin`.
- `ALTER TABLE ... ADD FOREIGN KEY` that points at such a key is error 1235 when the key keeps the case already, and changes nothing. It is accepted when another unique key on just these columns ignores the case.
- `CREATE TABLE` accepts such a foreign key. Do not make one: each write to the two tables then fails with `foreign key mismatch` ([#5295](https://github.com/skyphusion-labs/pagefeather/issues/5295)).
- In a `_bin` table, a unique key ignores the case here, but the check of a `MODIFY` or `CHANGE` of its column does not. When a row of the other table differs from its parent only in case, the statement is error 1452. MySQL does not accept such a row.
- MySQL can refuse an export of this database with error 3780, when a foreign key points at a primary key that is an index of its own. The two columns can show different collations.
- `utf8mb3` is recorded as `utf8`.
- A collation name is checked for its character set only. For example, `latin1_nope` is accepted.
- `CONVERT TO` does not make a `TEXT` column larger, and does not check the length of a key.
- A table that was made before this repair keeps its old record. There, a column can show `utf8mb4_0900_ai_ci` although it named no collation.
- `SHOW CREATE TABLE` names each column collation that ends in `_bin` or `_cs`, with one exception. It names another column collation only when it differs from the collation of the table.
- The exception: when a foreign key points at just the columns of the primary key, it does not name such a collation that is the same as that of the table, and the key ignores the case in a table that you make from the text.
- Apart from that, it does not name two collations on a column: a collation without `_bin` or `_cs` that is the same as that of the table, and `utf8mb4_0900_ai_ci` on a column of a `utf8mb4` table. Each of them ignores the case of the letters here. When you make the table again from this text, the column takes the collation of the table. The exception is a column of a primary key that is an index of its own, in a `_bin` or `_cs` table: that column stays `utf8mb4_0900_ai_ci`. In a `_bin` table, the record of another `utf8mb4_0900_ai_ci` column then shows the `_bin` collation. This database still ignores the case there, but MySQL does not.

### Tables that were made before this repair

No migration is necessary. Their record does not change until a statement names a character set or collation.

- If a table has a column with the record `utf8mb4_0900_ai_ci`, and the table has the record of another character set than `utf8mb4`, a column that you add or change with no character set takes `utf8mb4_0900_ai_ci`. MySQL gives it the character set of the table.
- If the table has the record of a `utf8mb4` collation, such a column takes that collation. The columns that are there can show another `utf8mb4` collation.
- An old record can hold the collation of one column as the collation of the table. This occurs when no column of the table has the record `utf8mb4_0900_ai_ci`. A column that you add then takes this collation, and WordPress can refuse an emoji in it. Run `ALTER TABLE t COLLATE utf8mb4_unicode_ci` before you add the column. The columns that are there do not change.

A dump that the built-in database made before this change can name `utf8` for a table that holds emoji. `$wpdb` then refuses those rows when you restore the dump. Make a new backup after the update. A new backup does not help a table that has both `utf8` and `utf8mb4` columns.

### What WordPress does with the record

WordPress reads the record of a column before it writes to it.

- `utf8` (`utf8mb3`): WordPress does not accept characters of four bytes, such as emoji. MySQL does not accept them also.
- `latin1`: WordPress counts bytes, so text with accents or other non-ASCII characters can be too long before the column is full. For example, 100 times `é` does not fit in `varchar(100)`. This is the same on MySQL. MySQL stores `?` for a character that `latin1` does not have. This database stores the text as you wrote it.
- Other character sets, such as `ascii`, `cp1251` or `gbk`: WordPress asks the database to convert the text. This database gives the text back with no change. Thus WordPress accepts and stores text that it does not accept on MySQL.

## A table change on D1 and Bunny Database (#5264)

On D1 and Bunny Database, an `ALTER TABLE` that copies the table sends all its writes as one batch. Deno runs each statement alone, as before. A batch is one transaction. A refused or stopped statement leaves the table, its rows and the record as they were, and a row that another request adds during the change is kept.

- When another request changes the same table or its record during the statement, the statement changes nothing and answers error 1213 (`Deadlock found when trying to get lock; try restarting transaction`). Run it again. When the other request dropped or renamed the table, the error can be `no such table` (1105 or 1146) in place of 1213. This statement changes nothing then too.
- On D1, when a statement of the batch is longer than 100,000 bytes or has more than 100 values, the change is refused with error 1235 before anything is sent. D1 does not take such a statement. A `CREATE` of more than 90,000 bytes that holds one text of 1,024 bytes or more (with its quotes) is also refused with error 1235.
- A large table can need more time than D1 gives one batch. The change then fails and nothing changes.
- On Bunny Database, Pagefeather waits 30 seconds for the answer of the batch. In a test, a copy of 1,500,000 rows of about 100 bytes with one index took 12.4 seconds (2027-01-02). Larger tables and replicas are not measured.
- On Bunny Database, the batch turns foreign keys off and on again, so a table that a key points to can be changed. When the statement adds a foreign key and `foreign_key_checks` is on, the batch checks the rows of the new key again, and a row with no parent gives error 1452.
- A table change still reads some record rows of each table in the database. With 5,000 tables it read 1.8 MB, used 4 MiB more PHP memory and took 0.25 to 0.6 s (local test, 2027-01-02).
- When the answer of D1 is lost, the statement fails, and the change can be done. Run `SHOW CREATE TABLE` before you run it again.
- When the answer of Bunny Database is lost, late or an HTTP error, the statement gets error 2013 (`Lost connection to MySQL server during query`), and the change can be done. It is not sent again, and the request sends no other statement. The whole request then fails, so you can see an error page and not error 2013. Run `SHOW CREATE TABLE` before you run the change again.
- A table whose record has other column names than the table itself, after an earlier failed change, does not have the protection of the single batch. It is changed one statement at a time, as before, so that the repairs below work. Pagefeather checks this before the first write.
- Not covered, and still several statements: `CREATE INDEX`, `DROP INDEX ... ON`, `OPTIMIZE TABLE`, `REPAIR TABLE`, `RENAME TABLE`, and an `ALTER TABLE` that only renames the table or an index.

## A change that repeats a unique key (#5253)

`ALTER TABLE` and `CREATE UNIQUE INDEX` answer error 1062 before they change something, when rows of the table would hold a unique or primary key two times. An `ALTER TABLE` that adds a column to the primary key answers error 1138 for a `NULL` in it, except for a primary key of one column that the statement makes `AUTO_INCREMENT`: the rows then get numbers (#5300).

- A unique key with a prefix length, such as `UNIQUE KEY (v(3))`, compares the whole value. Two values that have only the first three characters in common are both taken. MySQL refuses the second one.
- A key over a new column that has a `DEFAULT (...)` expression is not read first. If the rows break it, the statement fails and the key can stay listed with no index.
- A table can have such a listed key, unique or primary, from a change that failed before this repair. An `ALTER TABLE` that rebuilds the table answers error 1062 until you remove the rows that repeat, or drop the key in that statement. `RENAME TO` and `RENAME INDEX` do not read the rows first: they can fail with error 1105 after they wrote something. Remove the rows that repeat, or drop the key, before a rename. When such a primary key has a column with `NULL`, an `ALTER TABLE` that keeps the column `NOT NULL` answers error 1138, also one that drops the key.

## A lost write on the built-in database is a whole request (#3177)

On b-dosql PHP runs one unit of work at a time per site, so two requests never interleave their writes. When the isolate is reset in the middle of a request, the next isolate undoes that request's open frame. The client gets an HTTP 500 with `x-write-loss` when the gateway detects a lost write.

These limits apply to recovery:
- After a commit point. A DDL statement, an outbound HTTP call with a method other than GET, HEAD or OPTIONS, or an R2 copy or delete closes the frame, and what ran before it is kept. A call that is refused before it is sent does not close the frame (#4549). On the built-in database, a checkout can fail after a plugin has sent data to an outside service, such as a payment. The order can then stay in the store while its stock change and its email are lost, and the cart is full again. If the shopper tries again, the store can get a second order and a second payment; in our test the retry was accepted. After a failed checkout, check the orders, the stock and the payment service. We measured this with a failure that we injected, not a real one, and we do not know how often a real one occurs there. For a store, use the MySQL option. We did not test this failure there ([#4542](https://github.com/skyphusion-labs/pagefeather/issues/4542)).
- When recovery fails. The frame is then stranded and PHP is refused until a recovery works.
- For R2 files. They are outside the Durable Object's transaction.

### A rollback cannot undo a remote action (#3852)

An outbound GET, HEAD or OPTIONS call does not create a commit point. A plugin that uses GET to reserve stock can leave a reservation at another service even if the order disappears from the site database. The checkout POST can return HTTP 500 with `x-write-loss: rolled-back` and `rolledBack: true`. These describe the site database only. The gateway can also retry an incoming GET after a reset and send the outbound call again (not a GET with a method override, see below).

Use a read-only operation for GET. If an integration changes remote state, use a method such as POST and a unique key that the remote service uses to reject duplicates. Check the remote result before you retry a failed checkout. A commit point cannot guarantee that the remote call succeeded.

One transaction for a whole request cannot be built on this path: `BEGIN` is refused and `transactionSync` cannot span the awaits of a request. This was measured on a local workerd (wrangler 4.107.0, 2026-12-19), with the write path read at main `f0a90fff937e`. See the [#3177 comment](https://github.com/skyphusion-labs/pagefeather/issues/3177#issuecomment-7865716262) and the [results run](../results/runs/3177-commit-model.md).

Mail is a remote action too. On b-dosql, the timed cron run keeps its earlier writes before it sends a mail, so a later failure does not run the event and its mail again (see below). A page request does not do this for mail.

### When a database statement fails on the platform (#3969)

An isolate memory reset follows the lost write rules above (#4020). The statement failure rules below cover other platform failures.

On b-dosql, a failed statement on the platform, a write too, rolls back the database changes of the request (#4543). A commit point (see above) limits this:

- After a sent outbound call with a method other than GET, HEAD or OPTIONS, an R2 copy or delete, or a message sent through the SMTP bridge, a failed write does not roll anything back. The other writes of the request stay, so the request can be kept in half. A failed read still rolls back the changes after the last commit point.
- After a DDL statement, the DDL and the changes before it stay, and the answer is HTTP 500 with `x-write-loss: unknown` (#4569).
- If the rollback after a failed write fails too, the writes are kept, the answer is HTTP 500 with `x-write-loss: unknown`, and the site continues.
- If the rollback after a failed read fails, that request gets HTTP 500 with `x-write-loss: unknown`, and the site answers HTTP 503 until a recovery works (#4887).
- A request that is sent again can find the records of its first try. When the engine cannot read or delete them, it does not run PHP for that request: the answer is HTTP 503, and you can send it again (#4887).
- A rollback also deletes the media files that the rolled-back writes made, image sizes and edited images too. It deletes no file when the request deleted, renamed or wrote over a file that it did not make itself, because a file of the request can then be the only copy (#4887). The database rows are still rolled back. So after a rename and a rollback, the file has its new name and the row has the old one.
- A file also stays when the request made it after a commit point that kept database changes, for example the image sizes of an upload that was moved into place after a database write. A kept row can name that file (#4997). The rollback then deletes no file of the request.
- When the engine cannot record a new file, or cannot store the mark of a changed file, it refuses the upload or the image size if a rollback point is open or the request already recorded a file. Else the change goes on. The mark is then stored with the next rollback point, and if it cannot be stored, the database write is refused.
- An invoice PDF that the engine cannot record is not saved. The order does not fail for this: PHP gets no download link (#4887).
- A file can also stay when the engine cannot record a new file or cannot delete one. A file that stays in the bucket is not removed later. When a file of a request can have stayed, the answer to that request does not say that nothing was saved.
- The timed cron run has its own rule, below. With request frames off, nothing is rolled back.

We tested this with an injected failure in a local test, not on a hosted site.

### What a timed cron run keeps after a send (#4568)

On b-dosql, one timed cron run does a few jobs: Action Scheduler actions and WP-Cron events. A failed database statement on the platform rolls the run back, so its jobs run again. A send changes this. A send is an outbound call with a method other than GET, HEAD or OPTIONS, an R2 copy or delete, or a mail.

- Before the send, the engine keeps all that the run wrote so far. This includes the records of earlier jobs.
- After the send, each write of the same job is saved at once, as in stock WordPress. A later failure or an isolate reset does not undo it.
- The next job starts a new rollback point. A failure in it rolls back that job only, also when an earlier job sent something.
- A run that kept writes after a send does not answer that it rolled back.
- A rollback also deletes the media files that the rolled-back jobs made, image sizes and edited images too. If the engine cannot record a new file or cannot delete it, the run does not answer that it rolled back, and the file can stay in the bucket.
- A file that is made after a boundary, with no database write after it, stays in the bucket after a failure. No database row names it.
- A file that a job makes after its own send, or after another change that kept rows in the same job, is not deleted by a later failure. After such a file, the run deletes no file of its later jobs either, and it does not answer that it rolled back.
- If the lock ends a run while it deletes these files, it deletes no more of them. They stay in the bucket. The run counts as failed, so the next run can come later.
- A PHP transaction still works after a send: `ROLLBACK` undoes its own writes.

What is not covered:

- A failure or an isolate reset between the send and the write that records it repeats the send.
- The same is true when the record is inside a PHP transaction that does not reach `COMMIT`.
- A job that fails after its send stays half done. A WP-Cron event is already removed from the schedule, so it does not run again. An Action Scheduler action can stay `in-progress` and later be marked `failed`.
- A GET call that changes data at another service is not a send.
- The `/_runcron` operator command is a request, so it follows the page rules above.

We tested this with a fake site and an injected failure, not on a hosted site. It is not yet measured with the real Action Scheduler.

A full storage on a hosted site does not fail a statement. These rules do not apply to it. See [When the site storage is full](#when-the-site-storage-is-full).

If the site database kept no write, the engine returns HTTP 503 with `x-sql-failure` and `x-write-loss: none`. Before PHP starts, a request refused because recovery is still pending gets `Retry-After: 5`. After PHP starts, only GET, HEAD and OPTIONS get that header and a request to try again in a few seconds.

After a run that the engine ended while it held a plugin list, a database that refuses every write for good answers 503 on each request, because the old plugin list must be put back first (#5070). The engine keeps one row for each request in the table `_wp_frame`. A second attempt of a request has the same id, and the engine must delete the old row before PHP starts. When that delete fails and the row is there, or cannot be read, the request is refused. A stranded rollback or an unfinished clear of the undo log refuses requests too. In each of these cases the answer is HTTP 503 with `x-write-loss: none` when there is no row or the row proves a rollback; in each other case, and when the row cannot be read, it is HTTP 500 with `x-write-loss: unknown` and no `Retry-After` (#4887). So a request whose id has a kept row gets 500, also while recovery is pending. The second send of a GET, HEAD or OPTIONS has one more rule (#5086). Unless the record of the request id proved, before that send, that the first send saved nothing, no answer to it says that nothing was saved or asks you to try again: a queue refusal, a refusal of the request or a rollback answers HTTP 500 with `x-write-loss: unknown`. After a missed deadline there is no such proof, and with `REQUEST_FRAMES=off` there is none at all. When the table cannot be read for good, pages and cron are refused. The log line is `frame-row-forget-failed`. We read this from the code and tested it with an injected failure. It is not measured on a hosted site.

A REST request with `_method` or `X-HTTP-Method-Override` can run a write route even on GET. The engine treats a request with either override as one that can write (#4037). This covers every query name that PHP reads as `_method`, such as `.method` or `_method[]`, and every header spelling that PHP reads as `HTTP_X_HTTP_METHOD_OVERRIDE`. An override that names GET counts too.

For such a request, the gateway does not send it to the site again after an isolate reset or a missed object-call deadline. It does not give retry advice after PHP may have started. A reset, a platform internal error or a missed deadline returns HTTP 500 and asks you to check before you try again. An ordinary GET, HEAD or OPTIONS is still sent once more. After a missed deadline the first run can still be going, so a GET that changes data (`post-new.php` makes a draft, for example) can write twice: check before you try again (#1009). A request refused before it reaches PHP, such as by a full queue, can still ask you to try again. A Turnstile outage during checkout does not add a retry delay to a failed SQL write (#4019).

A POST or other write request that reached PHP gets no retry delay. The response asks the client to check external services before trying again. A remote action may have succeeded even if the database kept nothing. If a database write might have survived, the engine returns HTTP 500 with `x-write-loss: unknown` and no retry delay.

On the MySQL option with Hyperdrive, a write can get no answer: the engine gave the statement to the socket, and no answer came from the server. The answer to that request is HTTP 500 with `x-write-loss: unknown`, for any error text from the socket (#4879). The engine does not send the write again. What PHP gets depends on the text. A text that the engine knows as a lost connection, such as "Network connection lost.", reaches PHP as it is. For any other text, PHP gets error 2013, "mysql: connection lost after the statement was sent". An error that the server itself sends is a statement error, and PHP gets it. An error whose text the engine reads as a platform failure makes the answer a 503, for example errno 1205, "Lock wait timeout exceeded". The exception to the statement error is an error that says the session is gone (errno 1053, 1158 to 1161, 1927, 2006, 2013, 2055 or 4031): the engine treats it as no answer.

When a later statement of the request fails, the answer also says `x-write-loss: unknown` if the database accepted an earlier statement that can have saved something. This includes a write, `CREATE`, `ALTER`, `TRUNCATE` and `CALL`. These save nothing by themselves: a read, `BEGIN`, `BEGIN WORK`, `START TRANSACTION`, `SAVEPOINT`, `COMMIT`, `ROLLBACK`, and a `SET` of names, of the isolation level, of a session variable or of a user variable. On the SQLite option, the pragmas that only set the connection also save nothing. The engine counts each other statement and each other form as able to save.

A failed `INSERT`, `UPDATE`, `DELETE` or `REPLACE` does not count, because the database undoes the whole statement. A failed `CREATE`, `ALTER`, `DROP`, `TRUNCATE` or `RENAME` counts: a database such as MariaDB can keep a part. A failed `CALL`, a failed compound statement, and a failed statement of a kind that the engine does not know count, because a part can stay. A table that is not InnoDB, such as MyISAM, can keep a part of a failed write of many rows. The engine does not detect this.

A statement that the engine did not send does not count. A lost `COMMIT` does not count when the transaction holds only statements that save nothing.

An executable comment (`/*!` or `/*M!`) in a `SELECT`, `VALUES`, `WITH`, `SET`, `BEGIN`, `START` or `EXPLAIN` statement counts as able to save.

The engine reads the text of a statement. It cannot see a write that a stored function in a `SELECT` or in a `SET` makes. It also does not see the MariaDB sequence calls `NEXTVAL`, `NEXT VALUE FOR` and `SETVAL` in a `SELECT` as a write.

The default MySQL client cannot read a row of 16 MiB or more. A read of such a row, outside a transaction, is a statement error with that text, and it fails each time. For a statement that can write, such as `CALL`, the result is unknown.

We tested these rules with a fake socket, not on a live Hyperdrive.

### Do not leave a site on an older release after a rollback from 0.8.0 (#4356)

From 0.8.0, the undo log rows of an UPDATE or a DELETE use a new format (#4342). An older release (v0.7.2, or a build from `main` before #4342) cannot replay them.

This matters only when a frame is stranded with such a row and the site then runs the older release. Recovery fails with `Wrong number of parameter bindings for SQL query.` on every request, and the site stays blocked. Nothing is changed and no NULL is written: the log is kept.

**What to do:** deploy the new release again (roll forward). Recovery then works. Do not edit or delete `_wp_undo`.

The same can happen while one site's Durable Object moves between the two versions during a rollout. A frame that holds only INSERT rows also recovers on the older release. Measured in local workerd 1.20261208.1, not on a hosted site.

### After a rollback to an older release, the file mark table counts as a site table (#4997)

The engine keeps the file marks in the table `_wp_frame_mark`. A release without this table takes it for a table of the site. For example, its database export holds the table. **What to do:** deploy the new release again (roll forward), or restore the export to a site of the new build. We read this from the code. It is not measured on a hosted site.

### A very large row cannot be updated or deleted inside a request (#4356)

A stored row whose values total more than 1,950,000 bytes cannot be updated or deleted while a request frame or a PHP transaction is open. The statement fails with `undo row too large: SQLITE_TOOBIG`, because the old values do not fit in one undo log row.

## The persistent object cache is off by default (#2648)

This is about the built-in database. The persistent object cache is the second level of the object cache, in KV or Redis (`OBJECT_CACHE_L2`). It is off unless you turn it on.

We measured it on 2026-12-22 on Workers Free. A cold page was slower with it on: the p50 was 436 ms higher for the front page, 362 ms for an admin page and 479 ms for a REST request. The store answered every read, but a request made 51 to 80 reads, and they took 388 to 644 ms (p50 for each arm). The full table is in [the run](../results/runs/2648-object-cache-l2.md). Limits: one site with 20 posts, one client, a KV lifetime floor raised to 3600 s. Workers Paid and Redis were not measured.

An update turns it off for a site with no recorded choice, also where you chose `on` before the choice was recorded. See [start-here.md](start-here.md). To turn it on for a site that exists, run `worker update` or `site update` with `OBJECT_CACHE_L2=on`.

## The KV deletes that one request can use (#4081)

This applies when the persistent object cache is on, with pagefeather#4068.

One request writes at most 32 object cache entries to the store. For each further key that it sets, it sends a delete, so that an old value cannot be read there. On a site with the built-in database, one request sends at most 200 such deletes (8 with Redis). A site without a key token (approach A) has no such bound. On an instance that is already warm, the deletes also cover keys whose value did not change and was last written or read more than 45 s ago.

Measured in a test with a stand-in store, one writer, 100 unchanged values set in one request:

| When | Deletes |
| --- | --- |
| A new instance | 68 |
| The same page 10 s later | 36 |
| The same page 60 s after that | 68 |
| The values were read, then set unchanged 60 s later | 68 |

Workers Free allows 1,000 KV deletes a day ([KV limits](https://developers.cloudflare.com/kv/platform/limits/)). So a few such requests can use a large part of the day limit. A request with 32 writes or fewer sends none of these deletes. We did not measure how many entries a real page sets.

## A rolled-back transaction can leave a value in the persistent object cache (#3966)

This needs the built-in database, `OBJECT_CACHE_L2=on` and `REQUEST_FRAMES=off`. Code that caches a value in an SQL transaction and then runs `ROLLBACK` clears the value from memory, but not from KV or Redis. Another instance of the site can read it until it expires: 60 seconds when the code set no expiry, at most 24 hours. The `options` group and the identity groups (`users`, `user_meta` and the others) never go to that store. We read this in the code. We did not test it.

## A set past the write cap can leave an older object cache entry (#4048)

One request starts at most 32 writes to the persistent object cache. For a set past that, the site deletes the key. Some cases stay, with KV or Redis. We read them in the code. We did not test them on the platform.

- A request reads a key, finds nothing, and then sets it past the cap. No delete is sent. If another instance wrote the key in between, or KV still answered an earlier "not found", that value stays until it expires.
- A site without the built-in database has no key token, so it deletes every such key. A request that does this for very many keys can pass the platform limit for one invocation (1,000 KV operations; with Redis on Workers Free, 50 external subrequests). The deletes past the limit fail, and those values stay until they expire.
- A delete that the store refuses (for example the daily KV delete limit on Workers Free) leaves the value.
- Past the delete limit on the built-in database, the site drops the key token and sends no more deletes in that request. If storage refuses the token change, the keys past the limit are not deleted. This instance does not use the old token again. If it ends before the new token is stored, the next one reads those values until they expire.

## A failed token change can bring old object cache entries back (#3851, #4016)

This is about the built-in database. The site puts a random token in each key of the persistent object cache (KV or Redis), and drops the token when old entries must not be read again. A storage failure can stop that. The log line is `oc-token-failed`, with `op: delete` or `op: read`. That instance does not use the old token again, but it keeps this only in memory. If the instance ends before the next good storage access, the next one reads the old token, and entries made before are readable until they expire. On the built-in database, an entry with no expiry of its own lives 60 seconds in KV or Redis. An entry with its own expiry lives for that time, at most 24 hours. It can happen:

- at a start without the persistent cache (`OBJECT_CACHE=off`, `OBJECT_CACHE_L2` off, or no usable store), and at a start with the other store;
- at `wp cache flush`, `wp_cache_flush_group`, a WP-CLI run, the install and a database import. These say that they failed, or did not run;
- when the token could not be read: a delete made then does not reach KV or Redis.

## Other ways an old object cache entry can come back (#4015)

With the built-in database:

- You go back to a release without the token, and then forward again within 24 hours. The old release does not drop the token.
- You point the same backend at another store (another KV namespace, or another Redis database), change the site, and then point it back. The site cannot tell the two stores apart.
- You change the site name (`SITE_NAME`) or the site address (`SITE_ORIGIN`), change the site, and then change it back. The KV and Redis keys hold the site name and the host, and the token does not change. Entries made under the first address, and changed under the second, are read again.
- You go back to a release without the token, and do not go forward again. The old release reads keys without a token. These can hold entries from before the upgrade, so an old value can come back at the rollback itself. We read this in the code. We did not test it.

On approach A (external MySQL) there is no token. `wp cache flush`, WP-CLI, the install and an SQL import do not clear KV or Redis there. The default groups are safe. A group that you add with `OBJECT_CACHE_GROUPS` can be read old until it expires.

## Database move checks row counts (#2374)

The move from the built-in database to MySQL compares row counts. It has no per-table content digest. Equal counts do not catch a changed value, such as a rounded large integer or a TEXT value that is not valid UTF-8. The copy to MySQL stops at such a TEXT value and names it. The JSON export uses JavaScript numbers, which cannot represent every integer above 2^53 - 1 exactly.

## A database import does not check foreign keys (#5196)

`/_dbimport` loads each part into the built-in database with foreign keys off, and does not check them afterwards. A row whose parent row is not in the export is loaded as it is, with no message.

## A database export and TEXT that is not UTF-8 (#5156)

The export of the built-in database (`/_dbexport`) and of D1 keeps the bytes of a TEXT value that is not valid UTF-8. Its line holds `CAST(? AS TEXT)` with the bytes. These tools still do not keep such a value:

- The copy of the built-in database to MySQL (`/_mysqlexport`, and the snapshot mode of `dosql-to-mysqldump.py`) stops and names the table and the column. A MySQL `utf8mb4` column cannot hold such bytes.
- `dbmove-file.py from-sqlite` stops with an error.
- A Bunny Database cannot return such a value: the request that reads it fails, and so do the later statements of the same request. The import to Bunny Database stops before the load, counts such values and names the table, the column and the rowid of the first 20.
- An older `options-diff.py` can report no change when two such values have the same length.

The export stops when a table name, a column name or a default text holds such bytes.

The copy out of a Bunny Database keeps the bytes of a TEXT value. This was tested with a real Bunny Database on 2026-12-30 (#5166).

The export reads a row with such a value, or with a stored U+FFFD, a second time, so a table with many of them takes longer. When rows of the D1 database change between the two reads, the export can stop; run it again.

## The import to D1 or Bunny Database and foreign keys (#5197)

Both databases keep foreign keys on. The import of an SQLite file stops before the load when a row points to a row that does not exist. It counts such references and names the table and the rowid of the first 20.

The import to D1 and to Bunny Database writes the rows of a table that other tables point to first. When tables point at each other or at themselves and the rows are in the wrong order, the import can still be refused as a whole in two cases: a D1 load over about 1 MB, and, at any size, a file that has a foreign key that SQLite cannot check (for example a key on a column with no unique index). The database stays as it was. On 2026-12-30, on the Workers Free plan, a test file of 1.05 MB with rows in the wrong order loaded and one of 3 MB was refused.

## A path with `..` under uploads is refused (#4949)

On a server with a file system, `uploads/x/../a.jpg` names `uploads/a.jpg`. Here a file is an object in a bucket, and its name is not resolved. PHP cannot write, read, rename or delete a name with a `..` part: the call fails. A plugin that builds such a path must resolve it first.

An object that an earlier release stored under such a name stays in the bucket. PHP can no longer remove it, and an export of the media stops and names it. Delete it in the storage dashboard.

## Order locks and the version triggers on the MySQL option (#5067)

WooCommerce 11.4 writes and deletes a row `wc_store_api_order_lock_<id>` around a checkout. The version triggers skip these rows, so a checkout does not empty the options cache because of them.

A site from an older release has the old triggers. These steps make them again:

- A deploy from a clone (`deploy/deploy.sh`) does it.
- `pagefeather worker update` and `pagefeather site update` do it when the `SPIKE_TOKEN` environment variable holds the operator token of the site. The token is a Worker secret that the command cannot read back. Without it the command prints the step to run.
- In every other case, send `POST /_ocversions?op=install` with the header `x-spike-token`.

While the triggers are made, the site reads options per request. The page version counter (`PAGE_CACHE_VERSIONS`, off by default) has no automatic install. After the update, send `POST /_pcversions?op=install` with the operator token.

**A long transaction can hold the table.** A transaction that has read `wp_options` and stays open, or `LOCK TABLES ... READ` from a backup tool, stops the trigger statements. The install then says so. The versions table stays with no row: writes work and the site reads options per request. Run the deploy or the install again after the transaction ends.

Run one install or remove at a time. After a `busy` answer, run the same command again when the long transaction ends.

Do not run a remove while a backup runs. A backup tool that holds the MySQL instance backup lock (`LOCK INSTANCE FOR BACKUP`) can start in the middle of an install. If a remove runs during that same backup, the two waiting statements can finish later and leave a trigger with no table. Option writes then fail with error 1146 until an install or a remove runs again.

Also:

- The order of the install leaves no write uncounted under `REPEATABLE READ`, the MySQL default. Under `READ COMMITTED`, a write that stays open while the install finishes can leave one stale copy until the next option write.
- After you restore a database by another way than the import of this project, run `op=remove` and then `op=install`, for `/_ocversions` and for `/_pcversions` if you use it.
- If the MySQL user that made the triggers is deleted, option writes can fail. Run `op=remove` and then `op=install` as a user that exists.

We tested this on a local MySQL 8.4. We did not measure it on a live site.

## A killed media upload on approach A (#1039)

On approach A, an upload writes its files and then writes the attachment row. Those are separate steps. If the isolate is killed between them, the files can remain with no attachment, and the file name stays taken.

A killed upload can leave its files for up to one upload or one cron tick after 15 minutes. A partly saved attachment (a row without its sub-sizes) is kept, as WordPress keeps it.

The next media upload, or the cron tick when cron is on, removes a file only when its key is core's dated attachment path (`uploads/YYYY/MM/<file>`, a four-digit year, a month 01-12, and a file name with no further folder) and no attachment names it. A stale marker on any other key under `uploads/` (fonts, WooCommerce downloads and logs, a plugin folder) drops the marker and keeps the file. A database error during that check keeps the file.

## Engineering and operator-only limits

Limits that only an engineer or an operator meets (the WP-CLI operator route, a test-seam write, and the provisioning options) are on [Engineering and operator-only limits](../engineering/limits-engineering.md). Each one keeps its issue number and its figures there.

## A backup of a table with a generated column (#5147)

A database export leaves a generated column out of its rows, and the database computes it again at the restore. An export that an earlier release made of such a table does not restore: it stops with `cannot INSERT into generated column`. Export again with this release. Only a database made outside WordPress has such a column.
