# Conformance rows of sprint bl1203, WfP kind a (#1682): raw runs and failure classes

These are the redacted raw runs behind the 2026-12-04 `docs/results.md` rows with ids starting `#1682 kind a`. Each `kinda-<suite>/` holds the run's `results.json.gz` (one status per test), `run.log.gz`, `seed.log.gz`, `prepare.log.gz` and `report.json.gz` (Playwright's report, redacted by `tests/conformance/redact.py` on the box before it left; gzip so the dash gate skips upstream test names). `conditions.txt`, `job.log` and `resources.txt` are the job's own record of the whole run. The job's `finalize` scan passed on the box (33 files, 0 findings), and the laptop ran `scan.py check` again on the extracted copy with a positive control first (control ok, 33 files scanned, 0 with a finding, 20 value forms loaded: the Cloudflare and Browser Run tokens and the three MySQL passwords of the run). A planted copy of one value in a copy of `job.log` was found (the scan can go red). Limit: the laptop values file did not hold the five site secrets (they exist only on the box, where they were masked) or the MySQL server admin login, which this run never held.

**Posture.** Main `22d24a59e63a9b90e9f3f5bc5c5ad400a03527d8` (the v0.3.0 product, `15a39f0`, plus tests/, docs/ and deploy/box changes only; the list is in `conditions.txt`), engine tag `e187d5fa1`, build `22d24a59e63a-a-e187d5fa1-ca7027799-wooprimed`. Suites pinned in `tests/conformance/pins.env`; the exclude lists and the pins file have the same sha256 as the ev1130 run (`exclude-and-pins.sha256`). Browser Run Chrome **156.0.8078.4** (ev1130 ran 152.0.7977.64: the hosted browser moved), one worker, one Vultr `vhp-8c-16gb-amd` box in `lax` with no inbound, `PF_TIER=Hyperdrive`. Three throwaway kind a sites (`bl1203ka` wp, `bl1203kb` wc, `bl1203kc` wc-api; `deploy/wfp/site add --kind a`, Hyperdrive to Azure `wpref-mysql` westus2, `PLACEMENT=azure:westus2`), conformance build (`CONFORMANCE=on THROWAWAY=1 OBSERVABILITY=1`), each on its own database and user, removed afterwards. Job started 2026-12-04T05:24Z; arms ran wp 05:33:31Z to 05:39:04Z, wc 05:48:49Z to 07:17:52Z, wc-api 07:26:09Z to 07:34:04Z.

**Which store.** wp ran on the 2,609-product sample store, **preloaded by the lead** with the `mysql` client as the site's own database user before the box was made (the shipped loader's `/_sqlimport` fails on kind a at v0.3.0, #1478; #1558 restored a server-side snapshot instead). The lead's read-back: 28 tables, 0 differences against the prepared statements, orders 900, users 1, products 2609. After the add the job set the site's own admin password through `/_admin-password` and read the Store API product count (2609). wc ran on a fresh site (the suite's own store, the suite reset `SEED_RESET_STORE=1`), the same end state as #1558, where the sample store was emptied by SQL first. wc-api ran on its own fresh site with no reset (#1677; #1558 ran it after wc on the same store).

**Classes** are those of `docs/results-raw/ev1130/README.md`: SUITE (the test also fails on stock: in the ev1130 full stock run or in its isolated stock repeats, same pins and exclude lists), LATENCY (it fails on ours only and a server request in its window took 2 s or more; the #1078 class), NOT REPRODUCED and OURS (these need a repeat run; this run had none). The slowest request is the largest `phpMs` of the site's `perf` lines in Workers Logs for the test's window (the test's start to its end plus 3 s; 60 s slices, no slice reached the 2,000-event cap), read with a Workers Observability Read token from the retained logs of the removed sites `site-bl1203ka` and `site-bl1203kb`. **Limits:** there is no stock arm in this dispatch, so stock evidence is the ev1130 runs (the isolated stock repeats covered only the specs that failed on ours then; "n/a" means the test was not in them and only the full stock run, which passed, speaks); there is one run of each arm, so no test is classed NOT REPRODUCED or OURS. `write-loss`, `memory-reset` and `php-fatal` events: 0 in every failing test's window (needle search, `site-bl1203ka` and `site-bl1203kb`).

## WfP kind a, wp (22 tests): 21 expected, 1 unexpected

| spec | test | stock | window start | slowest server request | class |
| --- | --- | --- | --- | --- | --- |
| dashboard.test.js | Quick Draft > should allow Quick Draft to be created with Title and Content | 22 of 22 (ev1130 stock-wp) | 05:34:27Z | POST /wp-admin/post.php 4123 ms | LATENCY (#1078) |

The same test failed once on approach A in ev1130 (class NOT REPRODUCED there: its draft POST took 273 ms and it passed 3 of 3 on a repeat); kind a passed 22 of 22 in ev1130. Here its draft POST took 4.1 s and the test's 5 s wait for the draft title ran out. No repeat was run.

## WfP kind a, wc (229 tests): 196 expected, 25 unexpected, 8 skipped

Distinct failing tests, one run. Stock: ev1130 `stock-wc` (224 of 229) and its isolated repeats.

| spec | test | stock | window start | slowest server request | class |
| --- | --- | --- | --- | --- | --- |
| cart.spec.ts | can add and remove products, increase quantity and proceed to checkout - classic cart | full fail; isolated pass/pass/pass | 05:57:29Z | GET /classic-cart 4565 ms | SUITE (fails on stock: full run unexpected, isolated pass/pass/pass) |
| editor-tracking-selectors.spec.ts | Check selectors for tracking events | full pass; isolated pass/fail/fail | 06:12:16Z | GET /wp-admin/post.php 6181 ms | SUITE (fails on stock: full run expected, isolated pass/fail/fail) |
| order-emails-block-editor.spec.ts | saved email is sent from the customized post | full pass; isolated pass/pass/pass | 06:12:53Z | GET /wp-json/wp/v2/woo_email 405 ms | OPEN: no slow request, one run, no repeat |
| settings-email-listing.spec.ts | Preview action renders the file template for emails without a saved post | full pass; isolated pass/pass/pass | 06:15:17Z | POST /wp-json/e2e-options/update 2031 ms | LATENCY (#1078) |
| settings-email.spec.ts | See email preview | full pass; isolated n/a/n/a/n/a | 06:15:46Z | GET /wp-json/wc-analytics/admin/notes 2307 ms | LATENCY (#1078) |
| email-editor-loads.spec.ts | Can send test email | full pass; isolated pass/fail/fail | 06:17:37Z | GET /wp-admin/admin.php 4643 ms | SUITE (fails on stock: full run expected, isolated pass/fail/fail) |
| email-editor-loads.spec.ts | Can edit and save content | full pass; isolated pass/fail/fail | 06:18:09Z | GET /wp-admin/admin.php 2178 ms | SUITE (fails on stock: full run expected, isolated pass/fail/fail) |
| email-editor-settings-sidebar.spec.ts | Can update email subject and preview text | full pass; isolated pass/pass/pass | 06:20:34Z | GET /wp-json/wp/v2/woo_email 3682 ms | LATENCY (#1078) |
| email-editor-settings-sidebar.spec.ts | Can update email recipients | full pass; isolated pass/pass/pass | 06:20:59Z | GET /wp-admin/post.php 2719 ms | LATENCY (#1078) |
| add-product-task.spec.ts | Add product task displays options for different product types | full fail; isolated pass/pass/pass | 06:31:56Z | POST /wp-json/wc/v3/products/batch 11226 ms | SUITE (fails on stock: full run unexpected, isolated pass/pass/pass) |
| customer-payment-page.spec.ts | can pay for the order through the customer payment page | full pass; isolated n/a/n/a/n/a | 06:39:47Z | GET /wp-json/wc-admin/options 2490 ms | LATENCY (#1078) |
| create-variations.spec.ts | can generate variations from product attributes | full pass; isolated pass/pass/pass | 06:45:48Z | POST /wp-json/wc/v3/products 2257 ms | LATENCY (#1078) |
| create-variations.spec.ts | can manually add a variation | full pass; isolated pass/pass/pass | 06:46:29Z | none logged | LATENCY (#1078), lower confidence (a 10 s page.goto timeout in the test's hook (0 ms test); that request is not in the logs, it had not completed; other requests in the 40 s window took up to 9 s) |
| product-create-simple.spec.ts | can create a simple downloadable product | full pass; isolated n/a/n/a/n/a | 06:48:38Z | GET /product/downloadable-product-1796366816035/ 8604 ms | LATENCY (#1078) |
| product-grouped.spec.ts | should be able to add grouped products to the cart | full pass; isolated pass/pass/pass | 06:55:37Z | GET /product/elegant-cotton-chair 4923 ms | LATENCY (#1078) |
| product-grouped.spec.ts | should be able to remove grouped products from the cart | full pass; isolated pass/pass/pass | 06:56:09Z | POST /wp-json/wc/v3/products 2019 ms | LATENCY (#1078) |
| product-reviews.spec.ts | can approve a product review | full pass; isolated n/a/n/a/n/a | 07:02:17Z | POST /wp-json/wc/v3/products/batch 3051 ms | LATENCY (#1078) |
| product-reviews.spec.ts | can mark a product review as spam | full pass; isolated n/a/n/a/n/a | 07:02:50Z | POST /wp-json/wc/v3/products/batch 6230 ms | LATENCY (#1078) |
| product-variable.spec.ts | should be able to add variation products to the cart | full pass; isolated pass/pass/pass | 07:07:14Z | GET /product/handmade-cotton-towels 4736 ms | LATENCY (#1078) |
| product-variable.spec.ts | should be able to remove variation products from the cart | full pass; isolated pass/pass/pass | 07:07:48Z | POST /wp-json/wc/v3/products 2225 ms | LATENCY (#1078) |
| update-variations.spec.ts | can individually edit variations | full pass; isolated pass/pass/pass | 07:08:18Z | none logged | LATENCY (#1078), lower confidence (a 10 s page.goto timeout in the test's hook (0 ms test); that request is not in the logs, it had not completed; other requests in the 40 s window took up to 9 s) |
| colour-picker-swatch-height.spec.ts | colour swatch is correctly sized with WP 7.0 body class | full fail; isolated fail/fail/fail | 07:10:27Z | GET /wp-json/wc-admin/options 2578 ms | SUITE (fails on stock: full run unexpected, isolated fail/fail/fail) |
| shop-search-browse-sort.spec.ts | should let user search the store | full pass; isolated pass/pass/pass | 07:13:49Z | POST /wp-json/wc/v3/products/batch 3691 ms | LATENCY (#1078) |
| shop-search-browse-sort.spec.ts | should let user browse products by categories | full pass; isolated pass/pass/pass | 07:14:14Z | POST /wp-json/wc/v3/products/batch 3874 ms | LATENCY (#1078) |
| shop-search-browse-sort.spec.ts | should let user sort the products in the shop | full pass; isolated pass/pass/pass | 07:14:49Z | GET /product-category/cotton-automotive-rbn0d/ 6092 ms | LATENCY (#1078) |

Counts: 6 SUITE, 18 LATENCY (2 of them lower confidence), 1 OPEN (`order-emails-block-editor.spec.ts` "saved email is sent from the customized post": the slowest request in its window was 405 ms and there was no repeat, so it is neither LATENCY nor NOT REPRODUCED until it is repeated). 0 OURS-new.

The 8 skipped tests are the tests that follow in `product/update-variations.spec.ts` after "can individually edit variations" failed in 0 ms: its `page.goto` to `/wp-admin/post-new.php?post_type=product` hit the 10 s navigation timeout (error text in `kinda-wc/report.json.gz`). "can manually add a variation" in `create-variations.spec.ts` failed the same way. The ev1130 kind a runs had 0 skipped, so this is a new SHAPE of result, not a new class: both are admin page loads that did not finish in 10 s (#1078), but the request itself is not in the logs (it had not completed), which is why they are lower confidence. Compared with the ev1130 kind a wc rows (203 expected and 26 unexpected, 30 distinct failing tests over 2 runs): 16 of this run's 25 failing tests are among those 30; 9 are new here (`cart.spec.ts` classic cart is SUITE, the rest LATENCY or the OPEN one).

## WfP kind a, wc-api (214 tests): 214 expected, 0 unexpected

No failures; nothing to classify. Total 214 is the `[Hyperdrive]` figure (BL1681-ANSWER). ev1130 kind a wc-api also had 0 failures; stock 211 of 214.

---

# Sprint bl1203, approach A and WfP b-dosql (#1682): raw runs and failure classes

2026-12-04. These runs are in `appa/` and `bdosql/` (each holds `conditions.txt`, `job.log`, `resources.txt`, the add, remove, seed-pre, install and finalize logs, and one directory per suite with `results.json.gz`, `report.json.gz`, `run.log.gz`, `seed.log.gz`, `prepare.log.gz`, `summarize.log.gz` where the arm got that far). Both boxes ran in parallel on the same Cloudflare account and Browser Run, started 08:02Z, each on one Vultr `vhp-8c-16gb-amd` box in `lax` with no inbound. Main `22d24a59e63a9b90e9f3f5bc5c5ad400a03527d8` (the v0.3.0 product `15a39f0` plus tests/, docs/ and deploy/box changes only), engine tag `e187d5fa1`; the exclude lists and the pins file have the same sha256 as ev1130 (`exclude-and-pins.sha256` in this directory). Browser Run Chrome **156.0.8078.4** (ev1130 ran 152.0.7977.64; the hosted browser cannot be pinned). One worker, one run of each arm: no test is classed NOT REPRODUCED or OURS-by-repeat here. The finalize scan passed on each box (approach A: 28 files, 0 findings; b-dosql: 32 files, 0 findings) and the laptop ran `scan.py check` again on each extracted copy with the positive control first (control ok; approach A 42 value forms, b-dosql 28); a planted copy of one real value in a copy of `job.log` was found each time (exit 1). Limit: the laptop values files did not hold the five site secrets (they exist only on the box, masked) or the MySQL server admin login, which these runs never held.

**Classes.** SUITE: the test also fails on stock (the ev1130 full stock run or its isolated repeats, same pins and excludes). LATENCY (#1078): fails on ours only and a server request in its window took 2 s or more; "lower confidence" is a 10 s `page.goto` timeout whose request had not completed and so is not in the logs. On b-dosql the class OURS (#1572) is a test that fails on ours only with a `write-loss` or `memory-reset` event in its window (the in-memory write path of the b-dosql tier). OPEN: none of those, one run, no repeat. The window is the test's start to its end plus 3 s; the slowest request is the largest `phpMs` of the site's `perf` lines in Workers Logs (no 60 s slice reached the 2,000-event cap), read with a Workers Observability Read token from the retained logs of the removed sites (`bl1203ab` on approach A, `site-bl1203da` and `site-bl1203db` on b-dosql). A needle search for `write-loss`, `memory-reset` and `php-fatal` counted events per window; the table shows them as three numbers.

## Approach A (`deploy.sh VARIANT=a MYSQL=external`, Hyperdrive to Azure `wpref-mysql` westus2): wp not run, wc 10 unexpected of 229, wc-api 214 of 214

Sites `bl1203aa` (wp), `bl1203ab` (wc), `bl1203ac` (wc-api), each on its own database and user, `PF_TIER=Hyperdrive`, Terraform state in R2 (`wp-on-cf-tfstate`, `env:/<site>/deploy/<site>/terraform.tfstate`). This is the first live run of the job's approach A path: `deploy.sh`, the grants guard (the MySQL user reached its own database only, read back through the site's Hyperdrive binding, on all three sites), `destroy.sh` and the state read-back. The job did not log the state probe's positive control failing after any deploy (it would have failed the job), and the teardown read-back read HTTP 404 for all three state keys; the laptop repeated that with the deploy token's derived key (404 x3; a wrong secret on the same key answered 403, so the 404 was not an unauthenticated answer).

**wp arm: NOT RUN.** The preloaded store passed the job's readiness check (admin password set through `/_admin-password`, Store API 2,609 products), then the seed refused at 08:09:48Z: "the admin cannot log in through the form: no REST nonce after the login (503)", the response body "The site is busy. Please try again in a few seconds." The login POST itself answered 302 in 249 ms; the 503 came on the next request, which has no `perf` line in Workers Logs (no PHP ran for it), and the window holds 0 `write-loss`, `memory-reset` or `php-fatal` events. Cause not established; the arm was not repeated (the preloaded database was lost with the run; a repeat needs a fresh preload by the lead). There is no approach A wp number from this run. ev1130 approach A wp is the nearest evidence (21 of 22).

**wc arm** (fresh store, preseed, `SEED_RESET_STORE=1`; 08:19:32Z to 09:48:27Z): 219 expected, 10 unexpected, 0 skipped of 229. Stock 224 of 229 (ev1130). Classes: 2 SUITE, 6 LATENCY (3 of them lower confidence, page.goto timeouts), 2 OPEN. 0 OURS. No failing window holds a `write-loss`, `memory-reset` or `php-fatal` event.

Approach A wc, the 10 failing tests (one run):

| spec | test | stock | window start | slowest server request | write-loss/memory-reset/php-fatal events | class |
| --- | --- | --- | --- | --- | --- | --- |
| settings-email-listing.spec.ts | Preview action renders the file template for emails without a saved post | full pass; isolated pass/pass/pass | 08:47:20Z | GET /wp-admin/ 1783 ms | 0/0/0 | OPEN: no slow request, one run, no repeat |
| settings-email-listing.spec.ts | Email listing assets load only where the listing renders | full pass; isolated pass/pass/pass | 08:47:36Z | POST /wp-json/e2e-options/update 322 ms | 0/0/0 | LATENCY (#1078), lower confidence (a 10 s page.goto timeout; that request had not completed and is not in the logs) |
| settings-email.spec.ts | See email preview | full pass; isolated n/a/n/a/n/a | 08:48:02Z | GET /wp-json/wc-admin-email/settings/email/preview-subject 1978 ms | 0/0/0 | OPEN: no slow request, one run, no repeat |
| email-editor-settings-sidebar.spec.ts | Can update email status | full pass; isolated pass/pass/pass | 08:51:31Z | GET /wp-admin/post.php 5502 ms | 0/0/0 | LATENCY (#1078) |
| core-flows.spec.ts | Review drawer: pick per-conflict yours vs core and apply | full pass; isolated pass/pass/pass | 08:58:32Z | GET /wp-json/woocommerce-email-editor/v1/emails/105/change-summary 3727 ms | 0/0/0 | LATENCY (#1078) |
| add-product-task.spec.ts | Add product task displays options for different product types | full fail; isolated pass/pass/pass | 09:03:45Z | POST /wp-json/wc/v3/products/batch 11146 ms | 0/0/0 | SUITE |
| create-variations.spec.ts | can generate variations from product attributes | full pass; isolated pass/pass/pass | 09:16:16Z | GET /wp-json/wc-analytics/admin/notes 2362 ms | 0/0/0 | LATENCY (#1078) |
| colour-picker-swatch-height.spec.ts | colour swatch is correctly sized with WP 7.0 body class | full fail; isolated fail/fail/fail | 09:41:39Z | GET /wp-json/wp/v2/woo_email 3296 ms | 0/0/0 | SUITE |
| consumer-token.spec.ts | admin can manage consumer keys | full pass; isolated n/a/n/a/n/a | 09:41:56Z | none logged | 0/0/0 | LATENCY (#1078), lower confidence (a 10 s page.goto timeout; that request had not completed and is not in the logs) |
| settings-general.spec.ts | can update settings | full pass; isolated n/a/n/a/n/a | 09:42:20Z | GET /wp-admin/admin.php 704 ms | 0/0/0 | LATENCY (#1078), lower confidence (a 10 s page.goto timeout; that request had not completed and is not in the logs) |

The 2 OPEN tests (`settings-email-listing.spec.ts` "Preview action renders the file template ...", slowest request 1,783 ms; `settings-email.spec.ts` "See email preview", 1,978 ms) are close to the 2 s line but under it, so they stay OPEN. ev1130 approach A wc had 2 runs; this is one.

**wc-api arm** (its own fresh site, no reset, #1677; 09:55:24Z to 10:03:27Z): **214 expected, 0 unexpected of 214**, skipped 0. Stock 211 of 214 (ev1130); ev1130 approach A wc-api also had 0 failures.

## WfP b-dosql rerun (`SITE_KIND=b-dosql`, `PF_TIER=WfP`): wp 3 unexpected of 22, wc 125 unexpected and 22 skipped of 229, wc-api NOT RUN

Sites `bl1203da`, `bl1203db`, `bl1203dc` (set by hand so the names carry bl1203), the sample store loaded into `bl1203da` by the job's own loader (`/_dbimport`; every readback check passed: 2,609 products, 900 orders, 1 user). The reason for the rerun is Chrome 156 against the 152 of `wc1202g`.

**wp arm** (08:11:49Z to 08:16:33Z): 19 expected, 3 unexpected of 22 (`wc1202g`: 18 of 22). All three are OURS (#1572): each window holds one `write-loss` event; the media-upload test failed on "500 Internal Server Error: The request did not complete".

WfP b-dosql wp, the 3 failing tests:

| spec | test | stock | window start | slowest server request | write-loss/memory-reset/php-fatal events | class |
| --- | --- | --- | --- | --- | --- | --- |
| dashboard.test.js | should allow Quick Draft to be created with Title and Content | full pass; isolated none | 08:12:41Z | /wp-admin/admin-ajax.php 97 ms | 1/0/0 | OURS (#1572: write-loss event in the window) |
| general-settings-invalid-timezone.test.js | Does not allow saving an invalid timezone string with "" | full pass; isolated none | 08:15:34Z | /favicon.ico 2107 ms | 1/0/0 | OURS (#1572: write-loss event in the window) |
| media-upload.test.js | Test dismissing failed upload works correctly | full pass; isolated none | 08:16:10Z | none logged | 1/0/0 | OURS (#1572: write-loss event in the window) |

**wc arm** (08:23:15Z to 09:23:30Z, 59.9 minutes): **82 expected, 125 unexpected, 22 skipped of 229** (`wc1202g`: 60 of 229; the ev1130 b-dosql wc runs were INVALID, seed failed). Stock 224 of 229. Classes: 60 OURS (#1572), 15 LATENCY, 39 OPEN, 11 SUITE. Event counts across the 125 failing tests: 66 have a `write-loss` event in their window, none a `memory-reset`, 25 a `php-fatal` event; 44 fail with a 500 in the error text. 54 of the 125 have a server request of 2 s or more in their window. The 22 skipped tests follow hook failures. The 39 OPEN tests have no `write-loss` and no request of 2 s or more, so under this tier's known instability they are not shown to be anything; none is called a pass or a clean failure.

**wc-api arm: NOT RUN.** `setup` passed (authenticate, site setup), then the job's own check-state refused at 09:28:37Z: "the storage state admin.json: /wp-admin/ answered HTTP 500" ("the saved login is not real"), so the suite did not start (exit 3, no report). The site's window (09:28:05Z to 09:28:40Z) holds 1 `write-loss` and 2 `php-fatal` events. That is the b-dosql tier failing a guard, not a wc-api result; no wc-api number exists from this run (`wc1202g`: 193 of 244 on b-dosql). Not repeated.

Run to run, `wc1202g` and this run differ on wc by 22 tests and by the wc-api arm refusing; both are inside the b-dosql instability of #1572 (the shape of the tier, not a regression finding).

WfP b-dosql wc, the 125 failing tests:

| spec | test | stock | window start | slowest server request | write-loss/memory-reset/php-fatal events | class |
| --- | --- | --- | --- | --- | --- | --- |
| analytics-overview.spec.ts | a user should see 3 sections by default - Performance, Charts, and Leaderboards | full pass; isolated n/a/n/a/n/a | 08:23:41Z | none logged | 0/0/0 | OPEN: no write-loss and no slow request, one run, no repeat |
| analytics-overview.spec.ts | should allow a user to remove a section | full pass; isolated n/a/n/a/n/a | 08:24:06Z | /wp-json/jetpack/v4/connection 1668 ms | 0/0/0 | OPEN: no write-loss and no slow request, one run, no repeat |
| analytics-overview.spec.ts | should allow a user to add a section back in | full pass; isolated n/a/n/a/n/a | 08:24:23Z | /wp-json/wc-analytics/admin/notes 1575 ms | 0/0/0 | OPEN: no write-loss and no slow request, one run, no repeat |
| analytics-settings.spec.ts | should show Immediate mode by default when option is not set | full pass; isolated n/a/n/a/n/a | 08:24:44Z | none logged | 0/0/0 | OPEN: no write-loss and no slow request, one run, no repeat |
| analytics-settings.spec.ts | should switch from scheduled to immediate mode with confirmation modal - cancel flow | full pass; isolated n/a/n/a/n/a | 08:25:07Z | /wp-admin/admin-ajax.php 2139 ms | 0/0/0 | LATENCY (#1078) |
| analytics-settings.spec.ts | should switch from scheduled to immediate mode with confirmation modal - confirm flow | full pass; isolated n/a/n/a/n/a | 08:25:20Z | /wp-json/wc-analytics/imports/status 1549 ms | 0/0/0 | OPEN: no write-loss and no slow request, one run, no repeat |
| page-loads.spec.ts | can load WooCommerce > Home page | full pass; isolated n/a/n/a/n/a | 08:26:23Z | /favicon.ico 2199 ms | 1/0/0 | OURS (#1572: write-loss event in the window) |
| page-loads.spec.ts | can load WooCommerce > Reports page | full pass; isolated n/a/n/a/n/a | 08:27:18Z | /wp-json/wc-admin/options 2682 ms | 0/0/0 | LATENCY (#1078) |
| page-loads.spec.ts | can load WooCommerce > Settings page | full pass; isolated n/a/n/a/n/a | 08:27:35Z | /wp-admin/admin.php 2362 ms | 1/0/0 | OURS (#1572: write-loss event in the window) |
| page-loads.spec.ts | can load WooCommerce > Status page | full pass; isolated n/a/n/a/n/a | 08:27:55Z | /wp-admin/admin.php 2529 ms | 1/0/0 | OURS (#1572: write-loss event in the window) |
| page-loads.spec.ts | can load Analytics > Products page | full pass; isolated n/a/n/a/n/a | 08:29:20Z | /wp-admin/admin.php 1731 ms | 0/0/0 | OPEN: no write-loss and no slow request, one run, no repeat |
| page-loads.spec.ts | can load Analytics > Revenue page | full pass; isolated n/a/n/a/n/a | 08:29:36Z | /wp-json/wc-admin/plugins/active 3122 ms | 0/0/0 | LATENCY (#1078) |
| page-loads.spec.ts | can load Analytics > Orders page | full pass; isolated n/a/n/a/n/a | 08:29:56Z | /wp-json/wc-admin/plugins/active 2237 ms | 0/0/0 | LATENCY (#1078) |
| page-loads.spec.ts | can load Analytics > Variations page | full pass; isolated n/a/n/a/n/a | 08:30:15Z | /wp-admin/admin.php 250 ms | 0/0/0 | OPEN: no write-loss and no slow request, one run, no repeat |
| page-loads.spec.ts | can load Analytics > Categories page | full pass; isolated n/a/n/a/n/a | 08:30:35Z | /wp-json/wc/v3/orders 145 ms | 0/0/0 | OPEN: no write-loss and no slow request, one run, no repeat |
| page-loads.spec.ts | can load Analytics > Taxes page | full pass; isolated n/a/n/a/n/a | 08:31:22Z | /wp-json/wc-admin/plugins/active 2778 ms | 0/0/0 | LATENCY (#1078) |
| page-loads.spec.ts | can load Analytics > Downloads page | full pass; isolated n/a/n/a/n/a | 08:31:38Z | /wp-json/jetpack/v4/connection 2775 ms | 0/0/0 | LATENCY (#1078) |
| page-loads.spec.ts | can load Analytics > Stock page | full pass; isolated n/a/n/a/n/a | 08:31:56Z | /wp-json/wc-admin/plugins/installed 2462 ms | 0/0/0 | LATENCY (#1078) |
| page-loads.spec.ts | can load Analytics > Settings page | full pass; isolated n/a/n/a/n/a | 08:32:15Z | /wp-json/wc/v3/orders 133 ms | 0/0/0 | OPEN: no write-loss and no slow request, one run, no repeat |
| page-loads.spec.ts | can load Marketing > Coupons page | full pass; isolated n/a/n/a/n/a | 08:32:42Z | /wp-json/wc/v3/orders 12 ms | 0/0/0 | OPEN: no write-loss and no slow request, one run, no repeat |
| create-product-brand.spec.ts | Merchant can add brands | full pass; isolated n/a/n/a/n/a | 08:33:09Z | none logged | 0/0/0 | OPEN: no write-loss and no slow request, one run, no repeat |
| cart.spec.ts | can undo product removal in classic cart | full fail; isolated pass/pass/pass | 08:33:33Z | /wp-json/wc/store/v1/cart 1826 ms | 0/0/0 | SUITE |
| cart.spec.ts | can add and remove products, increase quantity and proceed to checkout - blocks cart | full fail; isolated pass/pass/pass | 08:33:52Z | /wp-json/wc/v3/payment_gateways/cod 1739 ms | 2/0/0 | SUITE |
| cart.spec.ts | can add and remove products, increase quantity and proceed to checkout - classic cart | full fail; isolated pass/pass/pass | 08:34:18Z | /wp-json/wc/v3/products/54 2859 ms | 1/0/0 | SUITE |
| checkout.spec.ts | guest can checkout paying with cash on delivery on blocks checkout | full pass; isolated pass/pass/pass | 08:35:06Z | /wp-json/wc/store/v1/batch 2069 ms | 1/0/0 | OURS (#1572: write-loss event in the window) |
| checkout.spec.ts | guest can create an account at checkout on blocks checkout | full pass; isolated pass/pass/pass | 08:35:58Z | /wp-json/wc/store/v1/cart 2636 ms | 0/0/0 | LATENCY (#1078) |
| checkout.spec.ts | guest can create an account at checkout on classic checkout | full pass; isolated pass/pass/pass | 08:36:15Z | /classic-checkout/undefinedwc/store/v1/cart 3839 ms | 1/0/0 | OURS (#1572: write-loss event in the window) |
| checkout.spec.ts | logged in customer can checkout with default addresses and direct bank transfer on blocks checkout | full pass; isolated pass/pass/pass | 08:36:52Z | /wp-json/wc/v3/taxes/8 2421 ms | 1/0/0 | OURS (#1572: write-loss event in the window) |
| checkout.spec.ts | logged in customer can checkout with default addresses and direct bank transfer on classic checkout | full pass; isolated pass/pass/pass | 08:37:34Z | /wp-json/wc/v3/products 216 ms | 0/0/0 | OPEN: no write-loss and no slow request, one run, no repeat |
| checkout.spec.ts | customer can login at checkout and place the order with a different shipping address blocks checkout | full pass; isolated pass/pass/pass | 08:38:08Z | /wp-json/wc/store/v1/cart 2994 ms | 0/0/0 | LATENCY (#1078) |
| checkout.spec.ts | customer can login at checkout and place the order with a different shipping address classic checkout | full pass; isolated pass/pass/pass | 08:38:26Z | /favicon.ico 2424 ms | 1/0/2 | OURS (#1572: write-loss event in the window) |
| checkout.spec.ts | existing customer can update the billing address and place the order with direct bank transfer on blocks checkout | full pass; isolated pass/pass/pass | 08:38:49Z | /wp-json/wc/v3/taxes/12 3311 ms | 2/0/0 | OURS (#1572: write-loss event in the window) |
| checkout.spec.ts | existing customer can update the billing address and place the order with direct bank transfer on classic checkout | full pass; isolated pass/pass/pass | 08:39:31Z | /classic-checkout/undefinedwc/store/v1/cart 3906 ms | 1/0/0 | OURS (#1572: write-loss event in the window) |
| cart-block-coupons.spec.ts | applies a coupon via the cart block form | full pass; isolated n/a/n/a/n/a | 08:40:06Z | /wp-json/wc/store/v1/cart 2385 ms | 0/0/0 | LATENCY (#1078) |
| cart-checkout-restricted-coupons.spec.ts | rejected coupon surfaces its error in cart and checkout | full pass; isolated n/a/n/a/n/a | 08:40:35Z | /wp-json/wc/v3/settings/general/woocommerce_currency 2397 ms | 1/0/0 | OURS (#1572: write-loss event in the window) |
| customer-list.spec.ts | Merchant can view a list of all customers, filter and download | full pass; isolated n/a/n/a/n/a | 08:42:10Z | /wp-json/wc/v3/customers 57 ms | 1/0/2 | OURS (#1572: write-loss event in the window) |
| account-emails.spec.ts | New customer should receive an email with login details | full pass; isolated n/a/n/a/n/a | 08:43:12Z | /favicon.ico 2449 ms | 1/0/0 | OURS (#1572: write-loss event in the window) |
| editor-tracking-selectors.spec.ts | Check selectors for tracking events | full pass; isolated pass/fail/fail | 08:44:29Z | /favicon.ico 2157 ms | 1/0/0 | SUITE |
| order-emails-block-editor.spec.ts | saved email is sent from the customized post | full pass; isolated pass/pass/pass | 08:44:55Z | /wp-admin/admin.php 219 ms | 0/0/0 | OPEN: no write-loss and no slow request, one run, no repeat |
| order-emails.spec.ts | Merchant can resend order details to customer | full pass; isolated n/a/n/a/n/a | 08:46:17Z | /favicon.ico 2067 ms | 1/0/0 | OURS (#1572: write-loss event in the window) |
| order-emails.spec.ts | Zero cost shipping method keeps its title in the order email | full pass; isolated n/a/n/a/n/a | 08:46:35Z | /wp-json/wc/v3/orders 959 ms | 0/0/0 | OPEN: no write-loss and no slow request, one run, no repeat |
| settings-email-listing.spec.ts | Email settings list view renders correctly and allows to edit email status and search | full pass; isolated pass/pass/pass | 08:47:25Z | /favicon.ico 2178 ms | 1/0/0 | OURS (#1572: write-loss event in the window) |
| settings-email-listing.spec.ts | Preview action renders the file template for emails without a saved post | full pass; isolated pass/pass/pass | 08:47:41Z | /favicon.ico 1882 ms | 1/0/2 | OURS (#1572: write-loss event in the window) |
| settings-email.spec.ts | See email preview | full pass; isolated n/a/n/a/n/a | 08:48:12Z | /favicon.ico 2112 ms | 1/0/0 | OURS (#1572: write-loss event in the window) |
| settings-email.spec.ts | Choose image in email image url field | full pass; isolated n/a/n/a/n/a | 08:48:21Z | /wp-json/e2e-options/update 14 ms | 0/0/0 | OPEN: no write-loss and no slow request, one run, no repeat |
| email-editor-loads.spec.ts | Can access the email editor | full pass; isolated pass/fail/fail | 08:49:24Z | /favicon.ico 3391 ms | 1/0/0 | SUITE |
| email-editor-loads.spec.ts | Can preview in new tab | full pass; isolated pass/fail/fail | 08:49:52Z | /wp-json/e2e-options/update 16 ms | 0/0/0 | SUITE |
| email-editor-loads.spec.ts | Can send test email | full pass; isolated pass/fail/fail | 08:50:16Z | /wp-json/wc-admin/options 2449 ms | 0/0/0 | SUITE |
| email-editor-loads.spec.ts | Can edit and save content | full pass; isolated pass/fail/fail | 08:50:49Z | /wp-json/e2e-options/update 43 ms | 0/0/0 | SUITE |
| email-editor-loads.spec.ts | Can use personalization tags in the Button block | full pass; isolated pass/fail/fail | 08:51:14Z | /favicon.ico 3041 ms | 1/0/0 | SUITE |
| email-editor-reset-template.spec.ts | Can reset a customized email template to default | full pass; isolated n/a/n/a/n/a | 08:51:41Z | /favicon.ico 192 ms | 1/0/0 | OURS (#1572: write-loss event in the window) |
| email-editor-settings-sidebar.spec.ts | Can update email status | full pass; isolated pass/pass/pass | 08:52:14Z | /wp-json/wc-admin/options 2310 ms | 2/0/0 | OURS (#1572: write-loss event in the window) |
| email-editor-settings-sidebar.spec.ts | Can update email subject and preview text | full pass; isolated pass/pass/pass | 08:52:44Z | /wp-json/e2e-options/delete 32 ms | 0/0/0 | OPEN: no write-loss and no slow request, one run, no repeat |
| email-editor-settings-sidebar.spec.ts | Can update email recipients | full pass; isolated pass/pass/pass | 08:53:11Z | /favicon.ico 2478 ms | 1/0/0 | OURS (#1572: write-loss event in the window) |
| backward-compat.spec.ts | BC no mass-fire on first upgrade: zero _available, one _backfill_completed | full pass; isolated n/a/n/a/n/a | 08:54:17Z | /wp-json/wc-email-test-helper/v1/tracks 3463 ms | 1/0/0 | OURS (#1572: write-loss event in the window) |
| core-flows.spec.ts | @pr Update-available indicator appears on email list and in editor | full pass; isolated pass/pass/pass | 08:55:05Z | /wp-json/wc-email-test-helper/v1/canonical-hash/new_order 2029 ms | 0/0/0 | LATENCY (#1078) |
| core-flows.spec.ts | @pr Selective apply succeeds and preserves customizations | full pass; isolated pass/pass/pass | 08:56:01Z | /wp-json/wc-email-test-helper/v1/tracks 3736 ms | 1/0/0 | OURS (#1572: write-loss event in the window) |
| core-flows.spec.ts | @pr Dismiss flow records the dismissed Tracks event | full pass; isolated pass/pass/pass | 08:56:11Z | /favicon.ico 1363 ms | 1/0/0 | OURS (#1572: write-loss event in the window) |
| core-flows.spec.ts | Review drawer: pick per-conflict yours vs core and apply | full pass; isolated pass/pass/pass | 08:56:52Z | /favicon.ico 2736 ms | 1/0/0 | OURS (#1572: write-loss event in the window) |
| round-trip-idempotency.spec.ts | Detection sweep is idempotent: second run touches zero posts | full pass; isolated n/a/n/a/n/a | 08:58:05Z | /wp-json/wc-email-test-helper/v1/tracks 2541 ms | 1/0/0 | OURS (#1572: write-loss event in the window) |
| my-account-addresses.spec.ts | can add billing address from my account | full pass; isolated n/a/n/a/n/a | 08:58:53Z | /favicon.ico 2939 ms | 1/0/2 | OURS (#1572: write-loss event in the window) |
| my-account-addresses.spec.ts | can add shipping address from my account | full pass; isolated n/a/n/a/n/a | 08:59:19Z | none logged | 0/0/0 | OPEN: no write-loss and no slow request, one run, no repeat |
| my-account-create-account.spec.ts | can create a new account via my account | full pass; isolated n/a/n/a/n/a | 08:59:30Z | none logged | 0/0/0 | OPEN: no write-loss and no slow request, one run, no repeat |
| my-account-downloads.spec.ts | can see downloadable file and click to download it | full pass; isolated n/a/n/a/n/a | 08:59:45Z | none logged | 0/0/0 | OPEN: no write-loss and no slow request, one run, no repeat |
| my-account-pay-order.spec.ts | allows customer to pay for their order in My Account | full pass; isolated n/a/n/a/n/a | 08:59:56Z | /wp-json/wc/v3/orders 347 ms | 0/0/0 | OPEN: no write-loss and no slow request, one run, no repeat |
| my-account.spec.ts | allows customer to login and navigate | full pass; isolated n/a/n/a/n/a | 09:00:34Z | /favicon.ico 2331 ms | 1/0/0 | OURS (#1572: write-loss event in the window) |
| add-product-task.spec.ts | Add product task displays options for different product types | full fail; isolated pass/pass/pass | 09:00:53Z | /favicon.ico 2821 ms | 1/0/0 | SUITE |
| add-product-task.spec.ts | Products page redirects to add product task when no products exist | full pass; isolated pass/pass/pass | 09:01:17Z | /wp-admin/admin.php 3848 ms | 1/0/0 | OURS (#1572: write-loss event in the window) |
| add-product-task.spec.ts | Products page shows products table when products exist | full pass; isolated pass/pass/pass | 09:01:40Z | /wp-json/wp/v2/ 3238 ms | 0/0/2 | LATENCY (#1078) |
| add-product-task.spec.ts | Products page redirects to add product task when no products exist and task list is hidden | full pass; isolated pass/pass/pass | 09:02:05Z | /favicon.ico 2815 ms | 1/0/0 | OURS (#1572: write-loss event in the window) |
| launch-your-store.spec.ts | Homescreen badge coming soon store only | full pass; isolated n/a/n/a/n/a | 09:02:44Z | /wp-json/wc-admin/onboarding/profile 3337 ms | 1/0/0 | OURS (#1572: write-loss event in the window) |
| launch-your-store.spec.ts | Homescreen badge coming soon entire store | full pass; isolated n/a/n/a/n/a | 09:03:06Z | /wp-json/e2e-options/update 20 ms | 1/0/0 | OURS (#1572: write-loss event in the window) |
| launch-your-store.spec.ts | Homescreen badge live | full pass; isolated n/a/n/a/n/a | 09:03:37Z | /wp-json/wc-admin/onboarding/profile 3738 ms | 1/0/0 | OURS (#1572: write-loss event in the window) |
| launch-your-store.spec.ts | Entire site coming soon mode (Block Theme (Twenty Twenty Four)) | full pass; isolated n/a/n/a/n/a | 09:04:17Z | none logged | 0/0/0 | OPEN: no write-loss and no slow request, one run, no repeat |
| launch-your-store.spec.ts | Entire site coming soon mode (Classic Theme (Storefront)) | full pass; isolated n/a/n/a/n/a | 09:04:38Z | none logged | 0/0/0 | OPEN: no write-loss and no slow request, one run, no repeat |
| setup-checklist.spec.ts | Can hide the task list | full pass; isolated n/a/n/a/n/a | 09:05:06Z | /wp-json/wc-admin/options 3267 ms | 1/0/0 | OURS (#1572: write-loss event in the window) |
| setup-checklist.spec.ts | Payments task list item links to Payments settings page | full pass; isolated n/a/n/a/n/a | 09:05:16Z | /wp-json/wc-admin/options 3949 ms | 1/0/0 | OURS (#1572: write-loss event in the window) |
| setup-checklist.spec.ts | Can connect to WooCommerce.com | full pass; isolated n/a/n/a/n/a | 09:05:29Z | /wp-json/wc-admin/options 2680 ms | 1/0/0 | OURS (#1572: write-loss event in the window) |
| create-order.spec.ts | can create a simple guest order | full pass; isolated pass/pass/pass | 09:05:41Z | /wp-json/wc/v3/settings/general/woocommerce_calc_taxes 2643 ms | 0/0/0 | LATENCY (#1078) |
| customer-payment-page.spec.ts | should show the customer payment page link on a pending order | full pass; isolated n/a/n/a/n/a | 09:05:55Z | none logged | 0/0/0 | OPEN: no write-loss and no slow request, one run, no repeat |
| order-bulk-edit.spec.ts | can bulk update order status | full pass; isolated n/a/n/a/n/a | 09:06:05Z | none logged | 0/0/0 | OPEN: no write-loss and no slow request, one run, no repeat |
| order-coupon.spec.ts | can apply a coupon | full pass; isolated n/a/n/a/n/a | 09:06:12Z | none logged | 0/0/0 | OPEN: no write-loss and no slow request, one run, no repeat |
| order-grace-period.spec.ts | guest shopper can verify their email address after the grace period | full pass; isolated n/a/n/a/n/a | 09:06:22Z | none logged | 1/0/2 | OURS (#1572: write-loss event in the window) |
| order-item-quantity-validation.spec.ts | the items panel Save button refuses a negative quantity | full pass; isolated n/a/n/a/n/a | 09:06:32Z | none logged | 0/0/0 | OPEN: no write-loss and no slow request, one run, no repeat |
| order-list-hidden-columns-small-screen.spec.ts | date/status copies follow the Columns menu below 782px | full pass; isolated n/a/n/a/n/a | 09:06:42Z | none logged | 0/0/0 | OPEN: no write-loss and no slow request, one run, no repeat |
| order-refund.spec.ts | can issue a refund by quantity | full pass; isolated n/a/n/a/n/a | 09:06:48Z | none logged | 0/0/0 | OPEN: no write-loss and no slow request, one run, no repeat |
| order-refund.spec.ts | can update order after refunding item without automatic stock adjustment | full pass; isolated n/a/n/a/n/a | 09:06:59Z | none logged | 1/0/2 | OURS (#1572: write-loss event in the window) |
| order-status-filter.spec.ts | should filter by Processing | full pass; isolated n/a/n/a/n/a | 09:07:08Z | none logged | 0/0/0 | OPEN: no write-loss and no slow request, one run, no repeat |
| create-product-attributes.spec.ts | can add custom product attributes | full pass; isolated n/a/n/a/n/a | 09:07:18Z | none logged | 1/0/2 | OURS (#1572: write-loss event in the window) |
| create-product-attributes.spec.ts | can create attribute terms from the attributes modal | full pass; isolated n/a/n/a/n/a | 09:07:26Z | none logged | 1/0/2 | OURS (#1572: write-loss event in the window) |
| create-variable-product.spec.ts | can create a variable product | full pass; isolated pass/pass/pass | 09:07:35Z | none logged | 0/0/0 | OPEN: no write-loss and no slow request, one run, no repeat |
| create-variations.spec.ts | can generate variations from product attributes | full pass; isolated pass/pass/pass | 09:07:54Z | /favicon.ico 2479 ms | 1/0/2 | OURS (#1572: write-loss event in the window) |
| product-create-simple.spec.ts | can create a simple virtual product | full pass; isolated n/a/n/a/n/a | 09:08:03Z | none logged | 1/0/0 | OURS (#1572: write-loss event in the window) |
| product-create-simple.spec.ts | can create a simple non virtual product | full pass; isolated n/a/n/a/n/a | 09:08:11Z | none logged | 1/0/0 | OURS (#1572: write-loss event in the window) |
| product-create-simple.spec.ts | can create a simple downloadable product | full pass; isolated n/a/n/a/n/a | 09:08:19Z | none logged | 1/0/0 | OURS (#1572: write-loss event in the window) |
| product-delete.spec.ts | can delete a product from edit view | full pass; isolated n/a/n/a/n/a | 09:08:28Z | none logged | 1/0/2 | OURS (#1572: write-loss event in the window) |
| product-delete.spec.ts | can quick delete a product from product list | full pass; isolated n/a/n/a/n/a | 09:08:35Z | none logged | 1/0/2 | OURS (#1572: write-loss event in the window) |
| product-delete.spec.ts | can permanently delete a product from trash list | full pass; isolated n/a/n/a/n/a | 09:08:43Z | none logged | 1/0/2 | OURS (#1572: write-loss event in the window) |
| product-edit.spec.ts | can edit a product and save the changes | full pass; isolated n/a/n/a/n/a | 09:08:50Z | none logged | 1/0/2 | OURS (#1572: write-loss event in the window) |
| product-edit.spec.ts | can bulk edit products | full pass; isolated n/a/n/a/n/a | 09:08:59Z | none logged | 1/0/2 | OURS (#1572: write-loss event in the window) |
| product-edit.spec.ts | can restore regular price when bulk editing products | full pass; isolated n/a/n/a/n/a | 09:09:06Z | none logged | 1/0/2 | OURS (#1572: write-loss event in the window) |
| product-edit.spec.ts | can decrease the sale price if the product was not previously in sale when bulk editing products | full pass; isolated n/a/n/a/n/a | 09:09:13Z | none logged | 1/0/2 | OURS (#1572: write-loss event in the window) |
| product-edit.spec.ts | increasing the sale price from 0 does not change the sale price when bulk editing products | full pass; isolated n/a/n/a/n/a | 09:09:21Z | none logged | 1/0/2 | OURS (#1572: write-loss event in the window) |
| product-export.spec.ts | preserves multiple selection through export and clear | full pass; isolated n/a/n/a/n/a | 09:09:29Z | none logged | 1/0/4 | OURS (#1572: write-loss event in the window) |
| product-grouped-stock-status.spec.ts | resets stock settings when converting a product to grouped | full pass; isolated n/a/n/a/n/a | 09:09:38Z | none logged | 1/0/2 | OURS (#1572: write-loss event in the window) |
| product-grouped-stock-status.spec.ts | resets external product stock settings and keeps it visible when out-of-stock products are hidden | full pass; isolated n/a/n/a/n/a | 09:09:46Z | none logged | 1/0/2 | OURS (#1572: write-loss event in the window) |
| product-grouped.spec.ts | should be able to add grouped products to the cart | full pass; isolated pass/pass/pass | 09:09:54Z | none logged | 0/0/0 | OPEN: no write-loss and no slow request, one run, no repeat |
| product-images.spec.ts | keeps the product image help tip aligned when the image changes | full pass; isolated n/a/n/a/n/a | 09:10:04Z | none logged | 1/0/2 | OURS (#1572: write-loss event in the window) |
| product-images.spec.ts | can manage the product image through the classic editor | full pass; isolated n/a/n/a/n/a | 09:10:12Z | none logged | 1/0/2 | OURS (#1572: write-loss event in the window) |
| product-images.spec.ts | can manage the product gallery through the classic editor | full pass; isolated n/a/n/a/n/a | 09:10:19Z | none logged | 1/0/2 | OURS (#1572: write-loss event in the window) |
| product-linked-products.spec.ts | add up-sells | full pass; isolated pass/pass/pass | 09:10:27Z | none logged | 1/0/2 | OURS (#1572: write-loss event in the window) |
| product-linked-products.spec.ts | add cross-sells | full pass; isolated pass/pass/pass | 09:10:34Z | /wp-json/wc/v3/products 3435 ms | 0/0/0 | LATENCY (#1078) |
| product-reviews.spec.ts | shopper can post a review | full pass; isolated n/a/n/a/n/a | 09:13:03Z | /product/electronic-bamboo-car/ 70 ms | 0/0/0 | OPEN: no write-loss and no slow request, one run, no repeat |
| product-tags-attributes.spec.ts | should see and sort attributes page with all its products | full pass; isolated n/a/n/a/n/a | 09:14:52Z | /wp-json/wc-admin/options 3234 ms | 2/0/0 | OURS (#1572: write-loss event in the window) |
| product-tags-attributes.spec.ts | can see products showcase | full pass; isolated n/a/n/a/n/a | 09:15:15Z | /favicon.ico 2585 ms | 1/0/0 | OURS (#1572: write-loss event in the window) |
| product-variable.spec.ts | should be able to add variation products to the cart | full pass; isolated pass/pass/pass | 09:15:42Z | /product/tasty-ceramic-pants/ 111 ms | 0/0/0 | OPEN: no write-loss and no slow request, one run, no repeat |
| product-variable.spec.ts | should be able to remove variation products from the cart | full pass; isolated pass/pass/pass | 09:16:04Z | /product/licensed-rubber-soap/ 103 ms | 0/0/0 | OPEN: no write-loss and no slow request, one run, no repeat |
| update-variations.spec.ts | can individually edit variations | full pass; isolated pass/pass/pass | 09:16:25Z | /wp-json/wc/v3/products 34 ms | 0/0/0 | OPEN: no write-loss and no slow request, one run, no repeat |
| colour-picker-swatch-height.spec.ts | colour swatch is correctly sized with WP 7.0 body class | full fail; isolated fail/fail/fail | 09:16:53Z | none logged | 0/0/0 | SUITE |
| shop-search-browse-sort.spec.ts | should let user search the store | full pass; isolated pass/pass/pass | 09:20:14Z | /wp-json/wc/v3/products/categories 3957 ms | 0/0/0 | LATENCY (#1078) |
| shop-search-browse-sort.spec.ts | should let user browse products by categories | full pass; isolated pass/pass/pass | 09:20:36Z | /product/handmade-aluminum-pants/ 61 ms | 0/0/0 | OPEN: no write-loss and no slow request, one run, no repeat |
| shop-search-browse-sort.spec.ts | should let user sort the products in the shop | full pass; isolated pass/pass/pass | 09:20:54Z | /product-category/concrete-home-amjrv/ 81 ms | 0/0/0 | OPEN: no write-loss and no slow request, one run, no repeat |
| create-page.spec.ts | can create new page | full pass; isolated pass/pass/pass | 09:22:24Z | /favicon.ico 2447 ms | 1/0/0 | OURS (#1572: write-loss event in the window) |
| create-post.spec.ts | can create new post | full pass; isolated n/a/n/a/n/a | 09:22:40Z | /wp-json/wp/v2/posts 80 ms | 0/0/0 | OPEN: no write-loss and no slow request, one run, no repeat |
| post-comments.spec.ts | logged-in customer can comment on a post | full pass; isolated n/a/n/a/n/a | 09:23:04Z | /wp-json/wp/v2/posts 80 ms | 0/0/0 | OPEN: no write-loss and no slow request, one run, no repeat |


---

# Repeats (BL1203-REPEATS): approach A wp and WfP b-dosql wc-api

2026-12-04, one repeat each of the two cells that did not run above, in parallel on two boxes (run names `bl1203ar-appa2`, `bl1203dr-bdosql2`), same main `22d24a59`, same job, Chrome 156.0.8078.4. Raw: `appa-repeat/` and `bdosql-repeat/` (same layout as `appa/`). Finalize scans: 15 files and 16 files, 0 findings; the laptop `scan.py check` repeated with the control first (control ok) and a planted real value in a copy of `job.log` was found each time. The three site names of the job are distinct and carry bl1203; the two arms not in ARMS got never-added names (`bl1203au`, `bl1203av`; `bl1203du`, `bl1203dv`) and the job logged "arm ... is not in ARMS: site ... is not added" for each.

## Approach A wp (site `bl1203ar`, the sample store preloaded into `pfa_bl1203a` by the lead): 22 expected, 0 unexpected of 22

Window 10:28:13Z to 10:34:40Z. Stock 22 of 22 (#1558 stock). The deploy, the grants guard (reaches `pfa_bl1203a` only) and the preloaded-store check (Store API 2,609) passed as before, then the seed ran (10:26:56Z to 10:28:07Z) and the suite finished 22 of 22. No failing test, so nothing to classify. Teardown state read-back HTTP 404 (job and laptop).

**What the first run's 503 was.** From the Workers Logs of the removed `bl1203aa` (08:09:28Z to 08:09:55Z): after `POST /wp-login.php` answered 302 a request queued on the PHP lock (`php-lock queued` 08:09:35Z); 13 s later the engine logged `stuck-released` and `shed, why: stuck`, the "site is busy" 503. The request that held the lock never finished, so it has no `perf` line and its identity is not in the logs; the hang's cause is not established. It did not recur in this run. This is one observation each way: the first run lost the arm to a lock shed, the repeat passed.

## WfP b-dosql wc-api (site `bl1203dr`, a fresh site, `PF_TIER=WfP`): 240 expected, 2 unexpected, 2 skipped of 244

Window 10:28:53Z to 10:33:41Z (the first run's wc-api arm was refused by the job's check-state, an admin 500). Stock 211 of 214 (the 30 `[Hyperdrive]` tests are included on WfP, BL1681-ANSWER, so 244). wc1202g (Chrome 152) had 193 of 244 on this tier.

| spec | test | stock | window start | slowest server request | write-loss/memory-reset/php-fatal events | class |
| --- | --- | --- | --- | --- | --- | --- |
| coupons.test.ts | can add coupon to an order | pass (ev1130 stock-wc-api) | 10:29:24Z | /wp-json/wc/v3/coupons/23 1532 ms | 0/0/0 | OPEN: the server answered 500 (expected 201), no slow request of 2 s or more, no marker event, one run, no repeat |
| product-list.test.ts | before / after | not in stock results | 10:31:06Z | /wp-json/wc/v3/products/45 455 ms | 0/0/0 | OPEN: expected 4 products, received 5; no slow request, no marker event, one run, no repeat |

The 2 skipped are `product-list.test.ts` "rating (asc)" and "popularity (asc)", the tests that follow "before / after" in that spec. 0 OURS (#1572) here: no failing window holds a `write-loss`, `memory-reset` or `php-fatal` event. Classification is at the same limit as above: one run.
